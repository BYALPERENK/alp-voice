# Ekran Paylaşımı — Tasarım

> Durum: **11. sürüm** (2026-12-23). E0 denemeleri yapıldı (§2.4), E1, E2 ve E3'ün kodu yazıldı (`src/lib/screen/`, `src/ui/`). Ekran kartıyla ve dar hatla E2 ölçümleri henüz yapılmadı (§12). Ana mimari: [MIMARI.md](MIMARI.md).

## 0. Kararlar

| Konu | Karar |
|---|---|
| Paylaşan sayısı | Odada aynı anda **bir kişi** |
| Kodlama | **Hep tek kodlama.** Görüntü bir kez kodlanır, herkese aynısı gider. Kişiye özel kalite yoktur |
| Hattı yetişmeyen izleyen | Uyarı görür, düzelmezse **görüntüsü otomatik kesilir**. Sesi sürer |
| Paylaşanın hattı yetmezse | Herkes uyarılır, ortak hız bir kez yarıya iner; yine yetmezse **paylaşım biter** |
| Bilgisayar sesi | **Var.** Uygulamanın kendi sesi (arkadaşların sesi) hariç bütün bilgisayar sesi gider |
| WebView2 güncellemesi yöntemi bozarsa | Yalnızca ekran paylaşımı kapanır, ses sürer |
| Biçim | **H.264** (ekran kartıyla, High/Main profil). Ekran kartı kodlayamıyorsa yedek: **aynı H.264'ü işlemciyle kodlamak**. Başka biçim yok; VP8 denendi ve kaldırıldı (§2.4) |
| Ayarlar | 720p, 1080p, 1440p, 4K × 15, 30, 60 fps |
| İzleyen sayısı | Sabit sınır yok; **internet testi** belirler, en çok 7. Test 28 Mbps'ye kadar ölçer; hızlı hatta üstü, izleyenler birer birer eklenerek denenir (§5.5) |
| Hangi ayarların seçilebileceği | **Donanım testi** belirler; bilgisayar başına bir kez yapılır |
| Paylaşım sırasında ayar değiştirme | Yok. Çözünürlük ve kare hızı sabittir; değiştirmek için paylaşım yeniden başlatılır |
| Pay | Bit hızı yukarı yuvarlanır, ayrıca oyun ve ses için pay bırakılır |

## 1. Amaç ve sınırlar

Odadaki biri ekranını ya da bir penceresini canlı paylaşır, isteyenler izler. Sunucu yine yoktur: görüntü de ses gibi doğrudan bilgisayarlar arasında, şifreli akar.

**Ses önce gelir.** Ekran paylaşımı ses bağlantısını kurmaz, kapatmaz, değiştirmez. Kaynak yetmezse önce görüntü durur. Hat ortak olduğu için "ses hiç etkilenmez" denemez; kabul edilen etki §11'de ölçülür.

**İlk sürümde var:** odada bir kişi ekranını ve isterse bilgisayar sesini paylaşır, isteyen "İzle"ye basar; tam ekran izleme; paylaşılan sesin ayrı ses düzeyi. Sesli oda yine 8 kişidir.

**İlk sürümde yok:** aynı anda birden çok paylaşan, tek bir uygulamanın sesini seçme, kişiye göre kalite, H.264 dışında biçim, oda sahibi değişirken kesintisiz paylaşım, kamera, uzaktan kontrol, kayıt.

## 2. Ölçümler

Ryzen 7 5800X3D + RTX 5090, yapay görüntü, aynı bilgisayar içinde. Çoğu satır tek koşudur: eğilim gösterir, kanıt değildir. **Oyun açıkken, gerçek internette ve zayıf bilgisayarda henüz deneme yapılmadı.**

### 2.1 Tek ve ayrı kodlama (2026-12-23, gerçek WebView2 159 penceresi, H.264)

| Ayar | Ayrı kodlama: izlenen fps / kodlayıcı yükü | Tek kodlama: izlenen fps / kodlayıcı yükü |
|---|---|---|
| 1080p 30, 7 kişi | 30 / %12 | 30 / %4 |
| 1080p 60, 7 kişi | **34** / %18 | 57–59 / %3 |
| 1440p 60, 3 kişi | 50 / %18 | 59 / %7 |
| 1440p 60, 7 kişi | ölçülmedi | 58 ve üstü / %6 |
| 4K 30, 3 kişi | ölçülmedi | 27–28 / %9 |
| 4K 60, 3 kişi | **22** / %19 | 52–53 / %12 |

- Tek kodlama **yükleme hızından kazandırmaz**: görüntü yine kişi sayısı kadar gider. İşlemci kazancı da sınırlıdır, çünkü şifreleme ve gönderme kişi başınadır (1440p 60: 3 kişide 0,56, 7 kişide 1,02 çekirdek).
- Hareket hâlindeyken 4 sn sonra katılan izleyen görüntüyü aldı.
- Bir izleyenin hattı 2 Mbps'ye düşürülünce diğerleri 30 fps'te kaldı. Yavaş olan 5 sn'nin 3,4 sn'sinde dondu, tamponu 1 sn'yi geçti.

### 2.2 Bilgisayar sesi (2026-12-23, gerçek WebView2 159 penceresi)

Uygulamada iki ton, başka bir programda (Edge) bir ton çalındı; bütün ekran sistem sesiyle yakalandı, içindeki tonlar ölçüldü (dB, −140 ve altı = yok).

| | Uygulamanın kendi sesi | WebRTC'den gelen ses (arkadaş sesi gibi) | Başka programın sesi |
|---|---|---|---|
| Ayar yokken | −54 | −48 | −54 |
| **`restrictOwnAudio: true`** | **−235 (yok)** | **−233 (yok)** | **−54 (aynen geçti)** |

Bilgisayarın sesi kapalıyken de çalıştı. Ekran seçici gerçek pencerede açıldı; "Sistem sesiyle paylaş" anahtarı seçicide **kapalı** geliyor.

### 2.3 Sesli sohbet, paylaşım sırasında (2026-12-22, Edge 159, ayrı kodlamayla; tek kodlamanın sonuçları §2.4'te)

"Kusur" = karşıda uydurulan ses oranı. Hat, araya konan bir UDP rölesiyle sınırlandı.

| Durum (3 izleyen) | Ortalama kusur | En kötü yarım saniye |
|---|---|---|
| Yalnızca ses | %0 | – |
| Sınırsız görüntü birden başladı, hat 5 Mbps | %5,6 | – |
| Kişi başı 1 Mbps, kademeli başlama, hat 5 Mbps | %0,0–0,1 | – |
| Ekran birden hareketlendi, hat 4 Mbps, görüntü hattın %75'i | %0,1–0,4 | %3–9 |
| Aynı, görüntü hattın %97'si | %2,2 | %32 |
| Hat paylaşım sırasında 10 → 2 Mbps düştü | %4,1 | %42 |

**Asıl koruma, görüntünün toplamını hattın belirgin altında tutmaktır.** Hat birden daralırsa ses ~1 sn bozulur; bunu hızlı tepkiyle önlemek denendi, işe yaramadı.

### 2.4 E0 sonuçları (2026-12-23, gerçek WebView2 penceresi → aynı bilgisayarda Edge, araya konan röleyle)

Çoğu satır 1–3 koşudur. Aksi yazılmadıkça 3 izleyen, 1080p 30, 4 Mbps.

| Konu | Sonuç |
|---|---|
| Sağlıklı hat (20 Mbps) | Oturunca ses kusuru %0; ses gecikmesi 40–70 ms |
| 7 izleyen, 720p 30, 26 Mbps hat | Hepsi 30 fps, ses kusuru %0,01 |
| Bir izleyenin hattı bozuldu | Ötekiler 30 fps'te kaldı, sesleri bozulmadı |
| Ortak hat 20 → 3 Mbps | İlk 1,5 sn kusur ~%30, sonraki 1,5 sn ~%12, hız yarıya inince %0,1–1. Hızlı koruma kapalıyken kusur %18'den ancak %6'ya indi, kuyruk erimedi |
| Hat 2 sn kesildi | Ses ~3 sn'de düzeldi, gecikmesi 10 sn sonra hâlâ ~300 ms. Görüntü kendi başına 10 sn'den uzun 5–15 fps'te kaldı; **bağlantı yenilenince** 3 koşunun 2'sinde herkes 2 sn'de 30 fps'e döndü, birinde bir izleyen 6 sn sonra hâlâ 21 fps'teydi |
| Yazı sayfası değişimi (kare 400–600 KB) | Aynı anda gönderince ses kusuru en kötü %22; sırayla %4–6 (son izleyenin ilk karesi 2,7 sn); 200 ms arayla %6 (1,7 sn) |
| Paket kaybı, H.264 | 200 ms tam kayıptan sonra 0,1–0,2 sn, 800 ms'den sonra en çok 1,1 sn. Duran ekranda son sayfa 1,0–2,0 sn'de geldi; saniyelik yineleme kapatılınca **hiç gelmedi** |
| İşlemciyle H.264 | 30 fps, 0,75 çekirdek (ekran kartıyla 0,26); kayıptan ≤ 0,4 sn, son sayfa ≤ 1,1 sn |
| VP8 | 0,84 çekirdek ama izleyen 5 fps gördü, son sayfa 1,9–4,4 sn, bir kez sayfa çöktü. **Kaldırıldı** |
| Bit hızı | Ortalama sapma en çok +%5, en kötü saniye +%11; 1440p ve 4K'da 60 fps yolu dahil. Oyun benzeri görüntüde kalite yüksek, hızla kayan yazıda belirgin düşük |
| Ses-görüntü farkı (gerçek ekran ve bilgisayar sesi) | Ses ortalama ~50 ms önde, %95'i 72 ms içinde; 5 dakikada kayma yok |
| İnternet testi | 3–24 Mbps hatta gerçeğin %67–91'i, hiç aşmadı; yavaş arkadaş doğru bulundu; ses kusuru en kötü %14; iptalden sonra trafik yok |
| Sınırın üstünü birer birer deneme | 40 Mbps hatta 1080p 60'ı 6 kişi izledi, ses temiz. 10 Mbps hatta fazla gelen 3. kişi sesin gidiş-dönüşünü 1–18 ms'den 96–129 ms'ye çıkardı; çıkarılınca düzeldi |
| Paylaşan ve izleyen küçültülmüş | 29 fps, donma yok (5 dk) |
| Durdurma | İşçi durdurunca son yeni kare 54 ms sonra; ana kısım 3 sn takılıyken de görüntü kesildi |

**Ölçülmedi:** oyun açıkken, farklı ekran kartında, gerçek internette, ekran kilidi, paylaşım sırasında ses aygıtı değişimi, 50 ms'den uzun gecikmede internet testi, 720p 15.

## 3. Bağlantı

### 3.1 Her izleyen için ayrı bir görüntü bağlantısı

Ses bağlantısına (`Peer`) dokunulmaz. Paylaşan ile her izleyen arasında ikinci bir `RTCPeerConnection` (`ScreenPeer`) açılır: tek yönlü bir görüntü ve istenirse bir bilgisayar sesi; veri kanalı yok. Mikrofon sesi hiçbir zaman buradan gitmez. Bağlantılar ayrıdır ama hepsi **aynı kodlanmış görüntüyü** taşır (§4.2).

| | Ayrı bağlantı (**seçilen**) | Sesle aynı bağlantı |
|---|---|---|
| Görüntüde hata | Yalnızca görüntü kapanır | Ses bağlantısının durumunu da bozabilir |
| Mevcut kod | Davet kodu, SDP denetimi, yeniden deneme aynen kalır | Tek seferlik kurulum yeniden görüşmeye çevrilir |
| Eski sürümler | Ses teklifi değişmez | Ses teklifine görüntü bölümü girer, 0.3.0 reddeder |
| Ağ yolu | Yeniden kurulmalı; ses çalışırken görüntü kurulamayabilir | Hazır |

Sesin çalışması görüntü bağlantısının kurulacağını **garanti etmez**; oran bilinmiyor, sahada ölçülür (hangi adımda kaldığı günlüğe yazılır: aday toplama, SDP, ICE/DTLS, ilk kare). Kurulamazsa "Görüntü bağlantısı kurulamadı" denir, ses sürer.

### 3.2 Paylaşım hakkı: oda sahibi verir

Görüntü oda sahibinden geçmez; sahibi yalnızca **kimin paylaştığını** belirler. Böylece herkes aynı paylaşımı görür, birbirine doğrudan bağlı olmayan iki kişi aynı anda paylaşamaz.

1. "Ekran paylaş"a basılır → pencere açılır, oda sahibinden hak istenir. Hak gelince internet testi (§5.2) çalışır; ilk kullanımda ondan önce donanım testi (§5.3) yapılır. Hak testten **önce** alınır; iki kişi aynı anda test yapamaz.
2. Test bitince ayarlar ve yanlarında "en çok N kişi" görünür; "Ekran veya pencere seç" düğmesi açılır. `getDisplayMedia` **bu tıklamanın içinde** çağrılır (tarayıcı taze bir tıklama ister).
3. Seçim yapılınca `screen-live` gönderilir. **Görüntü ancak sahip `live` durumunu onaylayınca gider.** Hak 120 sn içinde kullanılmazsa düşer. **Hak sürelidir:** paylaşan 3 sn'de bir rastgele numaralı `screen-renew` sorar, sahip aynı numarayla cevap verir. Süre, cevabın geldiği andan değil **sorunun gönderildiği andan** işler; kuyrukta bekleyip geç gelen eski onay süreyi uzatmaz. Sorulduğundan 9 sn sonra ulaşan cevap hiç sayılmaz. 9 sn taze onay yoksa görüntü ve bilgisayar sesi durur, 20 sn'de paylaşım biter. Cevap, sahibin o anki **üye listesini de taşır**; görüntü yalnızca bu listedekilere gider, listede kalmayan izleyenin yeri boşalır. Böylece "bu kişi atıldı" mesajı kaçsa bile gönderim sürmez. Bedeli: odaya yeni katılan ilk görüntüyü en çok 3 sn geç alır.
4. Oda sahibi değişirken ya da sahiple bağlantı tamamen kaybedilince paylaşım biter; yeniden başlatmak bir tıklamadır. Sahip, süren bir paylaşımı bitirebilir. Paylaşan bırakmadan biten bir paylaşımda (sahip bitirdi, paylaşan çıktı) eski paylaşan bundan habersiz en çok 9 sn daha gönderebilir; yeni hak, o bıraktığını bildirene ya da bu süre dolana kadar bekletilir. Oda sahibi değişirken yeni sahip eski dönemi bilmediği için en çok 9 sn'lik bir çakışma olabilir, kabul edildi.
5. Paylaşan oda sahibinin kendisiyse de aynı kurallardan geçer.

### 3.3 Mesajlar

Üye-sahip mesajları sahip bağlantısından, görüntü eşleştirmesi **paylaşan ile izleyen arasındaki mevcut `control` kanalından** gider. Buluşma sunucusu ve davet kodu işin içine girmez. İki üye arasında doğrudan bağlantı yoksa (MIMARI §6.4) izleme olmaz; düğme nedenini söyler.

| Mesaj | Yön | İçerik |
|---|---|---|
| `state` (var olan) | herkes → herkes | Yeni isteğe bağlı alan `screen: 1` = ekran protokolünün 1. sürümünü biliyor |
| `screen-ask` | üye → sahip | `epoch`, `sid`: hak iste. Oda doluysa cevap güncel `screen` durumudur |
| `screen-live`, `screen-release` | üye → sahip | `epoch`, `sid`: yakalama başladı / bitti |
| `screen-renew` | paylaşan → sahip | `epoch`, `sid`, `n` (rastgele): hakkım sürüyor mu? |
| `screen` | sahip → herkes | `epoch`, `rev` (artan), `owner`, `sid`, `phase` (`reserved`/`live`) ya da boş; `screen-renew` cevabında ayrıca `renewed`: `n` ve üye kimlikleri. Her zaman **tam durumdur** |
| `screen-info` | paylaşan → doğrudan bağlı üyeler | `sid`, biçim, çözünürlük, fps, `cap` (sınır), `used` (dolu yer), ses var/yok. Doluluğun tek kaynağı paylaşandır |
| `screen-probe` | iki yön | `sid`, `att`, `step` (`sdp`, `report`, `end`); raporda basamak numarası, o basamakta alınan bayt ve gecikme artışı |
| `screen-ping`, `screen-pong` | paylaşan → üye, cevabı | `n`: ses bağlantısının gidiş-dönüşü, paylaşırken saniyede dört kez (§5.5) |
| `screen-watch` | izleyen → paylaşan | `sid`, `att` |
| `screen-sdp` | iki yön | `sid`, `att`, `kind`, `sdp` |
| `screen-flow` | paylaşan → izleyen | `sid`, `att`, `queued` (sırada; bağlantı süreleri işlemez) / `sending` / `paused` |
| `screen-health` | izleyen → paylaşan | `sid`, `att`; saniyede bir, birikimli sayaçlar: alınan bayt, çözülen ve düşen kare, son çözülen kareden beri geçen süre, tampon, pencere görünür mü |
| `screen-slow` | paylaşan → izleyen | `sid`, `att`, `who`: sorun izleyenin hattında (`viewer`), izleyenin bilgisayarında (`decode`), paylaşanın hattında (`sharer`), tek izleyen olduğu için bilinmiyor (`link`), ya da uyarı kalktı (`none`) |
| `screen-stop` | iki yön | `sid`, `att`, `why`: `left`, `full`, `failed`, `slow`, `decode`, `limit` (paylaşanın interneti bir kişiye daha yetmedi, §5.5), `uplink`, `ended`, `renew` (bağlantı yenilenecek, izleyen hemen yeniden ister; yeri durur, §5.4) |

- **Kaçan mesaj kendiliğinden düzelir:** sahip `screen` durumunu değişince, üye katılınca ve 10 sn'de bir yeniden gönderir (boş durumu da: yoksa kaçıran üye odayı hep dolu görürdü). `screen-info` 10 sn'de, `screen-flow` 5 sn'de bir yinelenir; izleyen, 15 sn yinelenmeyen duraklamayı geçersiz sayar, oynarken 20 sn bildirim gelmezse yeniden bağlanmayı dener. Bu yineleme paylaşım hakkını **tazelemez**; onu yalnızca `screen-renew` cevabı yapar. Durum birini paylaşan gösteriyor ama o paylaşmıyorsa `screen-release`'i yineler.
- **Farklı bağlantılardan gelen mesajların sırası belli değildir.** İzleme isteği, sahibin `live` onayından önce gelirse paylaşan onu sıraya alır; bağlantıyı onaydan sonra kurar.
- **Ekran mesajları yalnızca `screen: 1` bildirmiş üyelere gönderilir ve yalnızca onlardan kabul edilir.** 0.3.0 tanımadığı mesajı zaten sessizce atıyor (koddan doğrulandı), ama hız hakkını harcamaz.
- **Gönderme koşulu görüntü ve bilgisayar sesi için aynıdır**, hepsi birden: yakalama geçerli; sahibin 9 sn'den taze son durumu `live`, `owner` ve `sid` benim; izleyen güncel üye; istek onun **şu anki** ses bağlantısından geldi ve o bağlantı ayakta. Koşul bozulunca ikisi birlikte kesilir: işçi o bağlantıya kare ve ses paketi vermez **ve** ses göndericisi boşaltılır (`replaceTrack(null)`). Kesilemezse o bağlantı kapatılır. Yetki kesin kalktıysa bağlantı doğrudan kapatılır.
- **Teklifi hep paylaşan gönderir**, çakışma olmaz. Adaylar toplandıktan sonra tek SDP gider (sesteki gibi).
- `sid` ve `att` 128 bit rastgele değerdir; sır değil, eski işlemleri ayıran işarettir. Denemeyi yalnızca yeni bir `screen-watch` yeniler; başka mesajdaki yabancı `att` yok sayılır, yinelenen mesaj etkisizdir, cevap yalnızca cevap bekleyen denemeye uygulanır.
- **Kanal sınırları:** bugünkü 4 KB sınırı görüntü SDP'sini reddeder (denemede teklif 4,4 KB). `screen-sdp` için ayrı üst sınır (32 KB) ve ayrı hız sınırı konur; ekran mesajları oda mesajlarının hakkını tüketmez. Gönderim başarısızsa ekran modülü bunu öğrenir (`send` bugün hatayı yutuyor).
- **Süreler:** teklif 15 sn, cevap 15 sn, bağlantı 20 sn, ilk kare 10 sn (izleyenin gerçekten çözdüğünü `screen-health` ile bildirmesine bakılır). Hata olursa bir kez kendiliğinden yeniden denenir. `paused` iken süre işlemez.

| Oda sahibi | Paylaşan | İzleyen | Sonuç |
|---|---|---|---|
| yeni | yeni | yeni | Görüntü çalışır |
| yeni | yeni | 0.3.0 | O kişi yalnızca ses alır |
| 0.3.0 | herkes | herkes | Paylaşım kapalı: "Oda sahibinin uygulamayı güncellemesi gerekiyor" |

### 3.4 SDP denetimi

Ses için olan `checkRemoteSdp` değişmez, görüntüyü reddetmeyi sürdürür. Görüntü için ayrı `checkScreenSdp(sdp, 'offer' | 'answer')`: tam bir etkin video bölümü, en çok bir ses bölümü (Opus); başka bölüm yok; teklif `sendonly`, cevap `recvonly`; simulcast yok; aynı satır, uzunluk ve aday sınırları. Bağlantıda ikinci ses, ikinci görüntü ya da veri kanalı çıkarsa yalnızca görüntü bağlantısı kapatılır. İnternet testinin geçici bağlantısı için de ayrı ve dar bir denetim vardır: yalnızca veri kanalı bölümü.

## 4. Yakalama ve kodlama

### 4.1 Yakalama

- `getDisplayMedia` kullanılır; ekran/pencere seçicisini WebView2 gösterir. Seçim olmadan yakalama başlamaz, uygulama kendi başına başlatamaz. Ses ayarları §9'da.
- Yakalama bir kez yapılır. Bir izleyenin ayrılması kaynağı durdurmaz.
- Rust tarafında mikrofon dışındaki izinleri reddeden kural gevşetilmez. Seçici için ek bir WebView2 olayı gerekip gerekmediğine E0 karar verir.
- Ekranın çözünürlüğünden büyük seçenek gösterilmez; görüntü yalnızca küçültülür. Geniş ekranlarda sınır, seçilen çözünürlüğün 16:9 **piksel sayısıdır**.

### 4.2 Bir kez kodla, herkese gönder

```
ekran → tek kodlayıcı (VideoEncoder) ─┬→ taşıyıcı 1 → izleyen 1
                                      ├→ taşıyıcı 2 → izleyen 2
                                      └→ taşıyıcı 3 → izleyen 3
```

1. Bir Web Worker içinde **tek** `VideoEncoder` görüntüyü kodlar; kimse izlemiyorken kodlamaz. Kodlayıcı hiçbir izleyenin bağlantısına bağlı değildir: bir izleyenin yavaşlaması ya da çıkması kaliteyi değiştirmez.
2. Her `ScreenPeer` **96×54**'lük boş bir "taşıyıcı" görüntü gönderir. Taşıyıcıyı işçi üretir (`MediaStreamTrackGenerator`): gerçek kare başına bir taşıyıcı kare. Boyut 128×72'yi geçmez; daha büyüğü ekran kartının kodlayıcısına gidebiliyor ve bir denemede 8 kareden sonra durdu. `RTCRtpScriptTransform` içinde taşıyıcının kodlanmış karesinin verisi gerçek kareyle değiştirilir. Paketleme, kayıp paketin yeniden gönderilmesi, gönderim hızı ve şifreleme WebRTC'de kalır.
3. İzleyen tarafında özel bir şey yoktur; sıradan bir WebRTC görüntüsü alır.

**Kurallar:**

- **Kare atlanmaz.** Her kare bir öncekine dayanır. Bir izleyene kare verilemediyse ona ancak yeni bir **tam kareyle** devam edilir.
- **Hızı WebRTC değil biz yönetiriz.** WebRTC'nin tıkanıklık denetimi yalnızca taşıyıcının küçük kodlayıcısını yavaşlatır, gerçek kodlayıcıyı etkilemez. Bu yüzden §5.4'teki hızlı koruma zorunludur.
- **Üç kuyruk ayrı izlenir:** kodlayıcı girişi (`encodeQueueSize`), taşıyıcı bekleyen kareler (yaş ve bayt sınırı bizde) ve WebRTC'nin kendi gönderim kuyruğu. Sonuncusu doğrudan okunamaz; teslim ettiğimiz bayt ile gönderilen bayt arasındaki farktan **tahmin edilir**. WebRTC'nin göndermeden attığı veri borç olarak taşınmaz: tahmin her saniye yeniden değerlendirilir, gönderim sürerken 2 sn erimeyen fark sıfırlanıp tam kareyle denenir.
- **Tam kare** herkes için ortaktır; yeni izleyen, kayıp ya da devam gerektiğinde istenir. İstekler birleştirilir, saniyede en çok bir tane üretilir. **Bir izleyen 10 sn içinde 3 kez kurtarma isterse** 10 sn boyunca onun isteği tam kare üretmez ve kötü süresi işler (başkası için üretilen tam kareden yararlanabilir); yoksa tek kişinin kaybı herkesin hattını büyük karelerle doldurur.
- **Kurtarma sonsuza kaçmaz:** izleyen "kare geliyor ama çözemiyorum" bilgisini her saniyelik `screen-health`'te yineler; tek bir mesajın kaybolması kalıcı donma yaratmaz.
- **Duran ekran:** ekran değişmeyince yakalama yeni kare vermez. Son kare saklanır ve **saniyede bir yeniden kodlanır** (değişmeyen görüntünün ara karesi çok küçüktür). Böylece son değişiklik karesi yolda kaybolduysa izleyen eksiği fark edip kurtarma ister, eski sayfada takılı kalmaz; sonradan katılan da boş ekran görmez.
- **Zaman damgası gerçek yakalama anıdır** ve her zaman artar; artmayan damgalı kareyi WebRTC sessizce atar. Bekleyen kare kalırsa araya bir taşıyıcı kare eklenir.
- **Büyük kareler sırayla gider.** Yazı dolu bir sayfa değişince tek kare 400–600 KB olabiliyor. Bu kare izleyenlere aynı anda değil **200 ms arayla** verilir. İzleyen sırası her seferinde döner. Bedeli, son sıradaki izleyenin yeni sayfayı 1–2 sn geç görmesidir.
- **Başlangıç hızı bildirilir:** izleyenin SDP cevabına, uygulanmadan önce `x-google-start-bitrate` (gerçek hızın ~1,25 katı) eklenir; yoksa sonradan gelen izleyen 5–10 sn takılıyor. `x-google-min-bitrate` **kullanılmaz**: dar hatta sesi bozuyor.
- **Bilgisayar sesi de işçiden geçer** (ses göndericisinde de dönüşüm vardır). Böylece uygulamanın ana kısmı takılsa bile süresi dolan yetki görüntüyle birlikte sesi de keser.

### 4.3 Biçim ve profil: sessizce işlemciye düşmesin

- **H.264'te profil seçimi zorunludur.** Denemede "Constrained Baseline" (`42e0…`) profiliyle WebRTC, hiçbir uyarı vermeden **işlemciye** (OpenH264) düştü. "High" (`64…`) ve "Main" (`4d…`) profilleri ekran kartını kullandı.
- Sıra: **ekran kartıyla High → ekran kartıyla Main → işlemciyle Main**. Baseline hiç kullanılmaz. Bağlantının SDP'sinde High ve Main **birlikte** sunulur: ekran kartı H.264 kodlayamayan ya da çözemeyen bilgisayarda tarayıcı High'ı hiç listelemiyor (ölçüldü); yalnızca High sunulsaydı bağlantı kurulamazdı. SDP'de anlaşılan yalnızca taşıyıcınınkidir, gerçek görüntünün profilini bizim kodlayıcımız belirler.
- Kodlayıcı `hardwareAcceleration: 'prefer-hardware'` ile açılır; desteklenmiyorsa bir sonraki seçeneğe geçilir. Bu bir tercihtir; tarayıcı ekran kartının kullanıldığını kesin söylemez. Günlüğe ölçülen hız yazılır, "ekran kartı kullanılıyor" diye kesin yazılmaz.
- **1440p ve 4K'da 60 fps:** kodlayıcı bu ayarı "desteklenmiyor" diye reddetti, ama kare hızı 30 diye bildirilip 60 kare verilince ekran kartıyla çalıştı. Denemede bit hızı istenenin en çok %5 üstünde kaldı (1440p 60: istenen 10, gerçek 10,4; 4K 60: istenen 24, gerçek 24,8 Mbps). Bu yol kullanılır.
- **Yedek:** aynı H.264 (Main), işlemciyle (`prefer-software`), en çok 1080p 30 fps; yetişmezse 720p 30; o da olmazsa paylaşım kapalı görünür. `isConfigSupported` yetmez: donanım testinde kısa bir gerçek kodlamayla, her paylaşımın başında da kaynağın ilk karesiyle doğrulanır; çalışmayan seçenek atlanır. Yedek **sessizce** devreye girmez: paylaşım penceresinde "Ekran kartın kullanılamıyor, işlemci kullanılacak; oyunda yavaşlama olabilir" yazar.
- **Biçim ve profil paylaşım boyunca sabittir**, `screen-info` ile duyurulur. Çözemeyen izleyen nedenini görür; onun için biçim değişmez. SDP'deki profil ve düzey, gerçek görüntünün düzeyini (4K 60 için 5.2) karşılamalıdır; taşıyıcı 96×54 olduğu için tarayıcı bunu kendiliğinden sağlamaz.
- 15 fps yazı içindir, 30 ve 60 fps hareket için. Ayrı bir "içerik türü" sorulmaz.
- AV1 ve H.265 daha az internet ister ama iki tarafta da uygun donanım gerekir; sonraya bırakıldı.

### 4.4 Çalışmazsa

Taşıyıcı yöntemi tarayıcının olağan kullanımı değildir; bir WebView2 güncellemesi bozabilir. Bu yüzden iki ayrı sınama vardır:

- **Öz sınama** (~1 sn): WebView2'nin **tam sürümü** her değiştiğinde. Bilinen içerikli bir tam kare, birkaç ara kare ve yeni bir tam kare kodla → taşı → çöz yolundan geçer; alınan çözünürlük ve içerik denetlenir.
- **Hız testi** (§5.3): yalnızca ekran kartı ya da WebView2 ana sürümü değişince.

Öz sınama geçmezse ekran paylaşımı "Bu WebView2 sürümünde çalışmıyor" diyerek kapanır; ses etkilenmez. İkinci bir kodlama yöntemi **yazılmaz**.

## 5. Kaç kişi izleyebilir ve ses önceliği

### 5.1 Hesap

```
izleyen sınırı = en küçüğü( aşağı yuvarla( (ölçülen boş hız − pay) / ayarın hesap hızı ), 7 )
pay            = en büyüğü( ölçülenin %20'si, 1 Mbps )
```

- **Hesap hızı**, kodlayıcıya verilen gerçek hızın yaklaşık %25 yukarı yuvarlanmışıdır (4 Mbps → 5 Mbps).
- **Pay** oyun, sonradan katılanların sesi ve ölçüm hatası içindir. Test sırasında süren sesler zaten hattı kullandığı için ayrıca düşülmez.
- Donanım bu hesaba girmez: tek kodlamada ekran kartının yükü kişi sayısıyla artmıyor. Donanım, hangi ayarların **seçilebileceğini** belirler.

| Ayar | Gerçek hız | Hesap hızı | Boş hız 20 Mbps | 28 ve üstü (ölçüm tavanı) |
|---|---|---|---|---|
| 720p 15 | 1,2 | 1,5 | 7 kişi | 7 |
| 720p 30 | 2,4 | 3 | 5 | 7 |
| 720p 60 | 3,6 | 4,5 | 3 | en az 4 |
| 1080p 15 | 2,4 | 3 | 5 | 7 |
| 1080p 30 | 4 | 5 | 3 | en az 4 |
| 1080p 60 | 6 | 7,5 | 2 | en az 2 |
| 1440p 15 | 4 | 5 | 3 | en az 4 |
| 1440p 30 | 7 | 9 | 1 | en az 2 |
| 1440p 60 | 10 | 12,5 | 1 | en az 1 |
| 4K 15 | 8 | 10 | 1 | en az 2 |
| 4K 30 | 14 | 17,5 | 0 | en az 1 |
| 4K 60 | 24 | 30 | 0 | 0, denenebilir |

Hesap hızı bilgisayar sesini (~128 kbps) ve paket yükünü **her zaman** içerir; ses kapalıyken de aynı tablo kullanılır. En dar pay 720p 15'tedir (~170 kbps); o ayar ölçülmedi.

Hızlar Mbps'dir. E0'da ölçülen ayarlarda kodlayıcı istenen hızı ortalama en çok %5 aştı, ağdaki ek yük ~%12 çıktı: ikisi hesap hızının içinde kalıyor.

### 5.2 İnternet testi: her paylaşımdan önce

Amaç genel bir hız ölçümü değil, **bu odaya güvenle ne kadar gönderilebileceğinin** tahminidir.

- Dış siteye bağlanılmaz. Deneme verisi, ekran protokolünü bilen oda üyelerine gönderilir, toplam hız aralarında bölünür. Odada böyle kimse yoksa test ve paylaşım açılmaz.
- Veri, yalnızca bu test için açılan **ayrı, geçici bir bağlantıdan** gider (tek veri kanalı, sırasız, yeniden göndermesiz). Ses bağlantısı ve oda mesajları test verisiyle aynı kuyruğa girmez; iptalde bağlantı kapatılır, kalan veri gitmez. Bağlantı kurulma süresi teste sayılmaz. Bu, görüntü bağlantısının kurulup kurulamayacağını da önceden gösterir.
- Hız 1,5 Mbps'ten başlar, 0,5 sn'lik basamaklarla artar: 8 Mbps'ye kadar 1,35, sonra 1,5 katı (~5 sn). Mesajlar 1100 bayttır, alıcılar 50 ms'de bir, kontrol kanalından rapor verir. Her veri parçası basamak ve sıra numarası taşır; alıcılar **basamak başına** aldıklarını bildirir. Değerlendirme, ölçülen gidiş-dönüş süresi kadar bekler. Gönderim tamponu küçük tutulur.
- **Temiz basamak**, dördü birden: hedeflenen hızın en az %90'ı **gerçekten gönderildi**; bunun en az %90'ı alındı; gecikme artmadı; alıcı raporu zamanında geldi. Sonuç, doğrulanan gerçek hızı aşamaz. Alıcının bildirdiği bayt gönderilenle sınırlanır.
- **Durma:** ilk temiz olmayan basamakta. Gecikme artışı = en iyi değerin 25 ms üstünde iki rapor üst üste (40 ms'de dar hatta ses fazla bozuldu). **Yalnızca bir alıcı** kötüyse ve diğerleri sağlıklıysa o alıcı testten çıkarılır, payı ötekilere geçer ve **aynı toplam hız yeniden ölçülür**. Test sırasında hedeflerden biri odadan çıkarsa test bütünüyle iptal edilir. Alıcı çıkarma bir testte en çok bir kez yapılır; o kişi ancak ötekilerle belirgin daha yüksek bir hıza çıkılırsa "hattı yavaş" sayılır (yoksa dolan ortak hat ona yıkılıyordu). Sonuç, **temiz geçilen son basamaktır**.
- **Ölçüm tavanı 28 Mbps'tir:** veri kanalı, hat ne kadar hızlı olursa olsun bu bilgisayarda 30–40 Mbps'de doydu. 28'e temiz ulaşan hat "hızlı" sayılır, üstü §5.5'teki gibi denenir. Testi görüntü yolundan yapmak denendi, daha erken (~14 Mbps) takıldı.
- Alıcı yalnızca `reserved` hakkı olan kişiden, paylaşım başına bir test ve sınırlı bayt kabul eder.
- **Sonuç o ana aittir, saklanmaz.** Paylaşım sürerken yinelenmez.
- **Üç sonuç:** yeterli → ayarlar açılır. Yetersiz → "Yükleme hızın görüntü paylaşmaya yetmiyor", paylaşım açılmaz. Ölçülemedi → "Ölçülemedi, yeniden dene", paylaşım açılmaz. Ölçülmemiş hatta görüntü gönderilmez.

### 5.3 Donanım testi: bilgisayar başına bir kez, eksik çıkarsa birkaç kez

- İlk paylaşımda birkaç saniye tek kodlayıcı en yüksek hızda çalıştırılır, saniyede işlenen piksel ölçülür. Bir ayar, ölçülen hızın **yarısına** sığıyorsa seçilebilir; öbür yarı oyuna ve diğer işlere bırakılır.
- 1080p, 1440p ve 4K gerçekten açılıp denenir; birinin sonucu ötekine uydurulmaz. Ekran kartı mı işlemci mi kullanılacağı da burada belirlenir.
- Sonuç veri klasöründe **ekran kartı adı ve WebView2 ana sürümüyle** saklanır. Klasör başka bilgisayara taşınırsa ya da WebView2 ana sürümü yenilenirse test yinelenir. Ayarlar'da "Yeniden ölç" vardır.
- Oyun açıkken yapılan ölçüm düşük çıkar. Kapalı kalan ayar varsa test sonraki paylaşımlarda, en az bir saat arayla ve toplam en çok dört kez yinelenir. Yük yalnızca düşürebildiği için sonuçlar birleştirilir: bir kez yeten ayar açık kalır, bir kez çalışan ekran kartı işlemciye yeğlenir.
- Paylaşım sırasında ekran 10 sn aralıksız hareketliyken kodlanan kare hedefin %80'inin altındaysa paylaşana daha düşük ayar önerilir (`pace.ts`); %90'a dönünce ya da izleyen kalmayınca öneri silinir. Yalnızca bilgi verir. Sınırı: kare hızı düşük bir içerik (ör. 24 karelik film) yavaş yakalamadan ayırt edilemez, metin bu yüzden "olabilir" der.

**Yakalama hızı (2026-12-24, oyun açıkken RTX 5090, 4K ekran):** iki ayrı nedenle hedefin ~%75'inde kalıyordu.

- **Pencere arkadayken kaba zamanlayıcı:** Windows 11, küçültülmüş ya da örtülmüş programın zamanlayıcısını 15,6 ms'ye çeker; Chromium ekranı bu zamanlayıcıyla yakalar. `timers.rs`, WebView2 tarayıcı süreci için bunu kapatır. Gerçek uygulama küçültülmüşken 1080p30: 21,5 → 29.
- **İşlemciye kopyalama:** Chromium yakalamaya sürenin en çok yarısını ayırır; kare başına ~12 ms süren kopya 60'ı ~40'a düşürüyordu. `WebRtcAllowWgcUsingTexture` özelliği kareyi ekran kartında tutar: 1080p60 ve 1440p60'ta 57 (60 değil: bekleme tam ms'ye yuvarlanıyor). Bu kare hemen kopyalanır (`own`): Chromium belleği yeniden kullanıyor ve kart kodlayıcısı koyu renkleri eziyordu.
- **Taşıyıcının renk etiketi** kodlanan görüntününkiyle aynı olmalıdır; izleyen onu gerçek görüntüye uygular.
- **Geri dönüş:** ekran kartı kullanılamayan bilgisayarda bu yol hiç kare vermez, Chromium kendisi eski yola dönmez. Arka arkaya iki deneme ilk kare gelmeden biterse `screen.slow` saklanır, kullanıcıdan uygulamayı yeniden açması istenir ve özellik sonraki açılışta verilmez. Ayarlar'daki "Yeniden ölç" bunu da sıfırlar (yeniden açılışta geçerli olur).

### 5.4 Hat yetişmeyince

İki ayrı düzen vardır: sesi hemen koruyan **hızlı koruma** ve kullanıcıya görünen **karar**.

**Hızlı koruma (ilk saniyeden itibaren, kimseye bir şey demeden):** bir izleyene teslim edilen ama gönderilemeyen veri 0,2 sn'lik görüntüyü aşarsa (yeni gönderilmiş büyük bir kare varsa onun boyu kadar pay eklenir; pay en çok 3 sn sürer, kuyruk eriyince biter) ona yeni kare verilmez; birikme eriyince tam kareyle sürer. Birden çok bağlantıda aynı anda olursa hepsi için uygulanır. Ses göndericilerine dokunulmaz. Hedef: hat daralınca sohbet sesi en geç **3 sn** içinde düzelir.

**Kesintiden sonra yenileme:** hat bir iki saniye kesilip dönünce WebRTC'nin hız tahmini dibe iniyor ve 10 sn'den uzun orada kalıyor. Bu yüzden görüntü bağlantısı (yalnızca o) bir kez yeniden kurulur. Koşullar hepsi birden: en az 1 sn gerçek kesinti oldu; hat en az 2 sn'dir temiz (ses bağlantısının gidiş-dönüşü kesinti öncesinin en çok 15 ms üstünde); görüntünün hız tahmini 3 sn'dir kesinti öncesinin yarısının altında; izleyenin son raporu kötü. Kesinti başına bir kez, bağlantı başına en az 60 sn arayla. Birden çok bağlantı etkilendiyse sırayla yenilenir. Başarılı yenileme kötü süreyi sıfırlar.

**Karar:** saniyelik `screen-health` ile kendi gönderim ölçümümüz birlikte değerlendirilir. Hızlı koruma yüzünden kare verilmeyen süre **kötü süre sayılır**; yoksa kişi sonsuza kadar duraklamış kalırdı.

| Süre | Ne olur |
|---|---|
| Bağlandıktan sonraki ilk 8 sn | Karar verilmez, bağlantı oturuyor (hızlı koruma çalışır) |
| 3 sn üst üste kötü | İzleyen uyarı görür: "Bağlantı bu görüntüye yetişemiyor" |
| 10 sn üst üste kötü | **Görüntüsü ve bilgisayar sesi otomatik kesilir, sohbet sesi sürer.** İzleyen: "Bağlantı yetişmediği için görüntü kapatıldı." Paylaşan da adıyla bilgi alır |
| Kesildikten 30 sn sonra | "İzle" yeniden açılır |

- **Kötü** sayılma: kaynak kare üretirken izleyenin çözdüğü kare, **kaynağın ürettiğinin** yarısının altında; ya da son bir saniyenin tampon ortalaması 1 sn'nin üstünde.
- **Rapor gelmezse:** 6 sn `screen-health` yoksa izleme doğrulanamıyor sayılır; 15 sn'de o kişinin görüntü bağlantısı kapanır ve yeri boşalır. Bu, paylaşanın hattının kötü olduğuna kanıt değildir.
- **Kötü sayılmama:** ekran duruyor ve saniyelik yineleme çözülüyorsa; izleyenin penceresi küçültülmüş ama veri geliyorsa; ses bağlantısı sallandığı için bilerek duraklatılmışsa.
- **Veri ulaşıyor ama çözülemiyorsa** sorun internette değil, izleyenin bilgisayarındadır: aynı süreler işler, mesaj "Bilgisayarın bu görüntüyü açmakta zorlanıyor" olur ve ortak hız düşürülmez.

**Sorun paylaşanın hattındaysa** iki koşul **birlikte** aranır: izleyenlerin yarıdan çoğu kötü **ve** paylaşanın kendi ölçümünde birden çok bağlantı sıkışık. Bir bağlantı, **son 5 sn içinde** gönderim biriktirdiyse ya da hızlı korumaya girdiyse sıkışık sayılır; kuyruk o an erimiş olsa bile. (Yoksa hızlı koruma, ortak karar için gereken kanıtı silerdi.) Kodlayıcının yetişmemesi ve izleyenin çözememesi hat sorunu sayılmaz. Uzaktan gelen rapor tek başına ortak hızı düşüremez, paylaşımı bitiremez.

| Adım | Ne olur |
|---|---|
| 3 sn üst üste kötü | Paylaşan: **"Yükleme hızın yetmiyor, kalite düşürülüyor."** İzleyenler: "Paylaşanın interneti yavaşladı." Ortak hız **bir kez** yarıya iner |
| Sonraki 8 sn | Karar verilmez, yeni hız oturuyor (hızlı koruma çalışır) |
| Yine 10 sn üst üste kötü | **Paylaşım biter.** Paylaşan: "Yükleme hızın yetmediği için paylaşım durduruldu. Daha düşük bir ayar seçebilirsin." İzleyenler: "Paylaşanın interneti yetmediği için yayın bitti." |

Hız yarıya inmişken sorun yalnızca azınlıkta sürerse, yalnızca onların görüntüsü kesilir. Tek izleyen varken sorunun kimin hattında olduğu ayırt edilemez, ama hızı düşürmek başka kimseyi etkilemez: bağlantı kendi ölçümümüzde de sıkışıksa iki tarafa "Bağlantı yavaş, kalite düşürülüyor" denir ve hız yarıya iner; yine olmazsa o kişi kesilir. **Hız, izleyen varken en çok bir kez yarıya iner; kimse izlemiyorken hız da bu hak da sıfırlanır.** Bağlantısı yeniden kurulan izleyenin kötü süresi ve oturma süresi kaldığı yerden işler; kendisi kapatıp açarsa baştan başlar.

**Kurallar çakışınca** (ortak karar hep önce uygulanır):

| Durum | Kişinin kötü süresi | Ortak kötü süre | Tam kare |
|---|---|---|---|
| Yetki ya da ses bağlantısı yüzünden duraklama | durur | o kişi sayılmaz | dönünce istenir |
| Hızlı koruma | işler | işler | kuyruk eriyince istenir |
| Ortak hız yeni düştü | sıfırlanır, 8 sn beklenir | sıfırlanır, 8 sn beklenir | gerekirse tek ortak istek |
| İzleyen çözemiyor | işler | o kişi sayılmaz | kurtarma sınırına bağlı |
| Kurtarma sınırı doldu | işler | tek başına kanıt değil | onun için üretilmez |
| Ekran duruyor, yineleme çözülüyor | işlemez | işlemez | gerekmez |

### 5.5 Paylaşım sırasında

1. Toplam, §5.1'deki kullanılabilir hızı aşamaz. Sınır doluysa "İzle" düğmesi "Dolu (N/N)" der (`screen-info`).
2. **Hızlı hatta sınırın üstü denenir.** Test tavana temiz ulaştıysa pencere "En az N kişi, bağlantın yeterse daha fazlası" der. N'den sonraki her izleyen denemedir: eklendikten sonra 6 sn başka kimse eklenmez. Gidiş-dönüş, ses bağlantısından saniyede dört kez kendimiz ölçülür (`screen-ping`): tarayıcının kendi değeri ~2,7 sn'de bir yenileniyor, geç kalırdı. Bu sürede ses bağlantılarının gidiş-dönüş süresi 1 sn boyunca 25 ms'den çok artarsa (yeni izleyenin ilk tam karesinin geçtiği ilk 1 sn sayılmaz) **son eklenen** çıkarılır ("Paylaşanın interneti bir kişiye daha yetmiyor") ve sınır o paylaşım için orada sabitlenir. Hızlı korumanın devreye girmesi tek başına ölçüt değildir: denemede ses temizken de girdi. Hız yarıya inmişken N'nin üstünde yeni yer açılmaz. Deneme yalnızca ekran hareketliyken, yer tutan **herkese** görüntü giderken ve karşılaştırılabilir ölçüm varken ilerler; yoksa ne geçer ne kalır. N sıfırsa (4K 60) "1 kişi denenebilir" yazar.
3. İzleyenler sırayla bağlanır; sıradaki, öncekinin ilk karesi çözülünce ya da 10 sn dolunca başlar. Cevap vermeyen biri sırayı kilitleyemez; sırada bekleme süresi bağlantı sürelerinden sayılmaz. Yeniden deneme ikinci bir yer kaplamaz; yeniden bağlanacak izleyenin yeri 5 sn tutulur.
4. Çözünürlük, kare hızı ve biçim değişmez; hız yalnızca §5.4'teki gibi bir kez yarıya iner. İnternet testi yinelenmez. Değiştirmek isteyen paylaşımı yeniden başlatır.

## 6. Yaşam döngüsü

| Olay | Sonuç |
|---|---|
| "Durdur", seçilen pencerenin kapanması, Windows'un durdurması | Paylaşım biter, herkese `screen: null` |
| Ekran kilidi, uyku, oturum kapanması | Paylaşım **durur**, kendiliğinden geri başlamaz |
| Paylaşan odadan ayrılır, atılır ya da oda kapanır | Paylaşım biter |
| İzleyen ayrılır ya da atılır | Yalnızca onun görüntü bağlantısı kapanır |
| Oda sahibi değişir | Paylaşım biter, yeniden başlatılabilir |
| İzleyenle ses bağlantısı sallanır (`disconnected`) | Ona kare ve bilgisayar sesi verilmez; bağlantı dönerse tam kareyle sürer, tamamen koparsa kapanır |
| Paylaşanın sahiple bağlantısı sallanır | Bütün görüntü **ve bilgisayar sesi** hemen durur; aynı bağlantı dönüp `live` yeniden onaylanırsa sürer, 20 sn'de dönmezse ya da tamamen koparsa paylaşım biter |
| İzleyenin hattı yetişmez | Uyarı, 10 sn sonunda yalnızca onun görüntüsü kesilir (§5.4) |
| Paylaşanın hattı yetmez | Herkese uyarı, hız bir kez yarıya iner; düzelmezse paylaşım biter (§5.4) |
| Görüntü bağlantısı kopar | Bir kez kendiliğinden yeniden denenir, ses etkilenmez |
| Yeni üye katılır | Paylaşımı görür, isterse izler; paylaşana bildirim gider |
| Son izleyen ayrılır | Yakalama sürer, şerit "Kimse izlemiyor" der |

**Geç biten işlemler:** her paylaşımın ve her denemenin bir nesil numarası vardır; her `await`'ten sonra hâlâ geçerli mi diye bakılır. Seçici açıkken oda kapanır, ekran kilitlenir ya da hak düşerse, sonradan gelen görüntü **hemen durdurulur** ve hiçbir yere gönderilmez.

**Durdurma sırası:** önce yakalama, sonra kodlayıcı durur ve saklanan son kare silinir; ardından bağlantılar kapanır, en son karşıya haber verilir. Ağ beklenmez. Parçayı kendimiz durdurunca `ended` olayı beklenmez, temizliği aynı işlev bitirir. İzleyen, durma mesajında ya da bağlantı kapanınca görüntüyü hemen kaldırır; son kare ekranda kalmaz.

## 7. Gizlilik ve güvenlik

- Paylaşım yalnızca kullanıcının düğmeye basması **ve** seçicide seçmesiyle başlar.
- Seçimden önce yazar: "Odadakiler ve sonradan katılanlar izleyebilir." Ses için ayrıca: "Bilgisayarındaki öbür sesler de gider: müzik, bildirimler, başka görüşmeler."
- Şerit, sesin de gidip gitmediğini gösterir.
- Uygulamanın her görünümünde kapatılamayan "Ekranın paylaşılıyor · N kişi izliyor · Durdur" şeridi durur, izleyenlerin adı görünür. Biri izlemeye başlayınca kısa bir ses çalar: uygulama küçültülmüşken şerit görünmez. Windows'un kendi göstergesi E0'da denenir.
- **Kodlar gizlenir:** davet ve arkadaş kodları kalite penceresi açılırken, yani ilk kareden **önce** maskelenir; kopyalama çalışır. Kurtarma kodu paylaşım boyunca gösterilmez. Kural tek yerdedir: `view.exposed` iken bütün `.textarea` kutuları noktalı görünür; yeni bir kod kutusu da bu sınıfı kullanmalıdır. Maske, bekleyen seçici ve yakalama **tamamen** kapanmadan kalkmaz; eski seçici sonuçlanmadan ikincisi açılmaz. Başka uygulamalardaki bilgiler ve Windows bildirimleri korunmaz.
- Uygulama görüntüyü kaydetmez; izleyenin kaydetmesini engelleyemez. Günlüğe pencere adı, SDP ve IP yazılmaz.
- Gelen mesajlar güvenilmez girdidir: kişi başına en çok bir görüntü bağlantısı; `screen-health` saniyede en çok 2 kez, tek başına ortak hızı düşüremez ve paylaşımı bitiremez (§5.4); izleyen yeri ilk `await`'ten önce ayrılır; `screen-watch` 2 saniyede en çok bir kez işlenir (arada gelenin sonuncusu süre dolunca); yalnızca güncel üyeden; SDP yalnızca beklenen denemeye uygulanır.
- Görüntü yalnızca zaten doğrudan bağlı üyeler arasında kurulur. Yeni bağlantı, karşıya ek bir ağ adresi (ör. VPN, IPv6) gösterebilir.

## 8. Arayüz

- Alt çubukta "Ekran paylaş" düğmesi → kısa test ("İnternetin ölçülüyor") → çözünürlük ve kare hızı seçimi, altında "Bu ayarla en çok N kişi izleyebilir" → Windows seçicisi. Bilgisayarın kaldırmadığı ya da hiç kişiye yetmeyen ayar kapalı ve nedeniyle görünür.
- Paylaşanın kartında "Ekran paylaşıyor · İzle".
- İzlerken görüntü üstte, üye kartları altta dar bir şeritte. Sığdır ve tam ekran (Esc ile çıkış). Başka görünüme geçilince izleme sürer: ses görüntü alanından ayrı bir öğede çalar (`ScreenAudio`), görüntü alanı dönünce yeniden kurulur.
- Paylaşım penceresinde "Bilgisayar sesini de paylaş" açıkken, seçicideki "Sistem sesiyle paylaş" anahtarının da açılması gerektiği yazar. Ses seçilmediyse paylaşan "Ses paylaşılmıyor" görür.
- İzleyende paylaşılan ses için ayrı ses düzeyi ve susturma vardır. "Herkesi sustur" onu da kapsar.
- İzleyenin durumları: bağlanıyor, internetin yetişmiyor (uyarı), internetin yetişmediği için kapatıldı, kurulamadı (yeniden dene), bitti.

## 9. Bilgisayar sesi

Birlikte video izlemek için gereklidir. Bütün sistem sesi olduğu gibi yakalansaydı arkadaşların kendi sesleri de içine girer, kendilerini yankılı duyarlardı. Bunu tarayıcı motorunun `restrictOwnAudio` ayarı çözüyor; ölçümde uygulamanın sesini tamamen dışarıda bıraktı (§2.2). Windows'a özel kod yazılmaz.

- `getDisplayMedia` ses ayarları: `restrictOwnAudio: true`, `systemAudio: 'include'`, `windowAudio: 'system'`, yankı/gürültü bastırma ve otomatik kazanç **kapalı** (müziği bozarlar).
- **Güvenlik kuralı:** yakalanan ses izinin `getSettings().restrictOwnAudio` değeri `true` değilse ses **hiç gönderilmez**, "Bu WebView2 sürümünde bilgisayar sesi paylaşılamıyor" denir. Görüntü sürer.
- **Ses yalnızca istenirse yakalanır.** İstenmeden gelen ses izi hemen durdurulur. İz biterse ya da yeniden oluşursa güvenlik kuralı yeniden uygulanır.
- **Görüntüyle birlikte kesilir:** duraklama, atılma, kilit ve bitişte görüntü için geçerli olan her kural ses için de geçerlidir (§3.3).
- Ses, görüntüyle aynı `ScreenPeer` içinden ve aynı `MediaStream` ile gider: Opus, stereo, 128 kbps. WebRTC sesi her izleyen için ayrı kodlar; yükü küçüktür. Mikrofonun gürültü bastırmasından ve ses algılamasından geçmez.
- **Hangi sesler gider:** uygulamamız dışındaki bütün programlar, tek bir pencere paylaşılsa bile (seçici pencerede de aynı anahtarı gösterdi; pencereyle yakalanan ses E2'de ölçülür). Yalnızca tek bir programın sesini seçmek ilk sürümde yok.
- **Kulaklık önerilir.** Hoparlör kullanılırsa filmin sesi mikrofona da girer ve arkadaşlar onu iki kez duyabilir. Paylaşım penceresinde yazar.
- E2'de bakılacaklar: bütün ekran ve pencere yakalamada, varsayılan olmayan çıkışta, Bluetooth'ta ve paylaşım sırasında aygıt değişince uygulama sesinin dışarıda kalması; gerçek stereo. Geçmeyen durumda bilgisayar sesi kapalı kalır.

## 10. Kod yapısı

```
src/lib/screen/
  messages.ts      mesaj türleri ve biçim denetimi (call/protocol.ts buradan alır)     E1
  sdp.ts           checkScreenSdp, checkProbeSdp, başlangıç hızı                       E1
  budget.ts        ayarlar, kodlayıcı sırası, izleyen sınırı, birer birer deneme (saf) E1
  grant.ts         paylaşım hakkı (oda sahibi tarafı, saf)                             E1
  health.ts        yetişemeyen izleyen ve ortak hat kuralı (saf)                       E1
  ports.ts         oda ve medya ile sınır                                              E1
  sharing.ts       paylaşan tarafın durum makinesi                                     E1
  watching.ts      izleyen tarafın durum makinesi                                      E1
  session.ts       ikisini ve oda sahibini bir arada tutar, mesajları dağıtır          E1
  encode.worker.ts tek kodlayıcı, son kare, taşıyıcılar (encode-messages.ts: mesajları) E2
  fanout.ts        kuyruk, tam kare ve hızlı koruma kuralları (saf)                    E2
  broadcast.ts     yayın: işçi, taşıyıcı ve izleyen bağlantıları                       E2
  screen-peer.ts   tek görüntü bağlantısı (gönderen/alan)                              E2
  renew.ts         kesinti sonrası yenileme kararı (saf)                               E2
  ramp.ts          internet testinin kuralları (saf); ping.ts: ses gecikmesi (saf)     E2
  line-test.ts     internet testi (gönderen ve alan)                                   E2
  hw-test.ts       donanım testi (hw.worker.ts) ve saklanan sonuç                      E2
  self-test.ts     öz sınama (§4.4)                                                    E2
  capture.ts       getDisplayMedia, iz olayları, ses güvenlik kuralı                   E2
  media.ts         bunları oturumun istediği arayüzde birleştirir                      E2
  screen.svelte.ts oturumun odaya ve arayüze bağlanması; text.ts: metinler              E2
src/ui/views/ScreenStart.svelte (paylaşım penceresi), ScreenStage.svelte (izleme alanı)  E3
src/ui/ScreenBar.svelte (şerit), ScreenAudio.svelte (izlenen ses)                      E3
```

`room.svelte.ts` yalnızca dar bir arayüz verir: üye bağlandı/koptu, gelen `screen-*` mesajı, `send(id, m)`, sahip değişti, oda bitti, kilit/uyku. Temizlik `closeLink` ve `teardown` içinden çağrılır (yalnızca `onLinkEnd` yetmez: `removeMember` onu atlar). Ekran modülü odanın iç durumuna dokunmaz; ekran modülünde yükselen hata odaya geçmez.

## 11. Testler

- **Birim:** mesaj biçimi, boyutu ve yetkisi; paylaşım hakkı (aynı anda iki istek, süre dolması, eski `epoch`/`rev`); `checkScreenSdp`; profil sırası (Baseline hiç seçilmez); izleyen hesabı; internet testinin durma kuralları; kuyruk ve tam kare kuralları; yetişemeyen izleyen kuralı (uyarı, kesme, düzelme, duran ekran, küçültülmüş izleyen); paylaşanın hattı kuralı (bir kez yarıya inme, sonra bitme, uydurma raporla **tetiklenmeme**); süreli onayın dolması ve geç gelen onayın sayılmaması; çakışma tablosunun her satırı; duraklamada sesin de kesilmesi; `restrictOwnAudio` doğrulanmadan sesin gönderilmemesi; durum makinesi (eski `sid`/`att`, çift tıklama, N yer için N+1 istek).
- **Sıra yarışları:** `watch` `live` onayından önce; eski `release`/`stop` yeni paylaşımdan sonra; sahip değişirken geç dönen seçici; ses sallanırken görüntünün ayakta kalması; kaçan `screen` durumu.
- **Uçtan uca (Edge, yapay görüntü):** izle/durdur/yeniden izle; 3 izleyen, **ilki** ayrılınca diğerleri sürer; duran ekranda sonradan katılma; paylaşırken ayrılma, atılma, kilit, sahip değişimi; seçici açıkken oda kapanması ve kilit; başlat/durdur 50 kez sonunda açık kaynak kalmaması; gerçek 0.3.0 ile uyum.
- **Ekran kartı denetimi (gerçek WebView2, elle):** her ayarda kodlayıcının ekran kartında çalıştığı GPU kullanımından doğrulanır.
- **Bilgisayar sesi (gerçek WebView2):** arkadaş sesi dışarıda, başka programın sesi içeride (§2.2'deki ton ölçümü yinelenir); ses-görüntü farkı; ses kapalı seçilince ses bölümünün hiç açılmaması.
- **İnternet testi (röleyle, 3–100 Mbps):** sonuç gerçek hattı hiç aşmaz ve en az %60'ını bulur; test sırasında ses kusuru artışı ≤ 1 puan.
- **Dar hat (röleyle):** başlama, izleyen eklenmesi, duran ekranın hareketlenmesi, paylaşanın hattının daralması, yalnızca bir izleyenin hattının bozulması. Görüntü hattın %75'i ya da altındayken: ortalama kusur artışı ≤ 1 puan, en kötü yarım saniye ≤ %15, sohbet sesine eklenen gecikme (yüzde 95'lik) ≤ 50 ms, ses bağlantısı hiç kopmaz. Bir izleyen kesilirken **diğerlerinin** sesi ve görüntüsü bozulmaz.
- **Dolu oda:** 8 kişi, hesabın izin verdiği en çok izleyen, gürültü bastırma açık; izlemeyenlerin duyduğu ses de ölçülür.
- **Karşı deneme:** nesil denetimi, izleyen kotası, `closeLink` temizliği, kuyruk sınırı, profil seçimi, kesme kuralı ve ses güvenlik kuralı tek tek kaldırılınca ilgili test düşmeli.

## 12. Aşamalar

| Aşama | İçerik | Geçiş koşulu |
|---|---|---|
| E0 Deneme | Atılacak kodla gerçek pencerede. **Yapıldı:** tek kodlama, sonradan katılma, yavaş izleyen, 4K ve 60 fps; seçicinin açılması; uygulama sesi hariç bilgisayar sesi. K1–K9 ölçüldü (§2.4) | Aşağıdaki tablo. Kalan maddeler E2 ve E4'te tamamlanır |
| E1 Protokol | Mesajlar, paylaşım hakkı, SDP denetimi, hesap ve kesme kuralları, durum makinesi. **Yazıldı** | Birim testler |
| E2 Birleştirme | Yakalama, tek kodlayıcı, `ScreenPeer`, iki test, oda bağlantısı, sade arayüz. **Kod ve ekran kartsız uçtan uca testler yazıldı**; ekran kartıyla, gerçek seçiciyle ve dar hatla ölçümler sırada | Uçtan uca ve dar hat testleri |
| E3 Arayüz | İzleme alanı, şerit, kod maskeleme, ayarlar. **Yazıldı**, ekran kartsız uçtan uca testleri geçti | Arayüz incelemesi |
| E4 Saha | Arkadaşlarla gerçek internette; farklı ekran kartları (AMD, Intel) ve en az bir zayıf bilgisayar; OpenTIP | Kurulma oranı ve ses ölçülmüş, büyük sorun yok |

**E0 geçiş koşulları** (sınırdaki durumlar en az 5 kez yinelenir):

| # | Ölçüm | Geçme koşulu | Durum |
|---|---|---|---|
| K1 Kuyruk | Bir izleyenin, sonra paylaşanın hattı 8 → 2 → 0 → 8 Mbps | Kuyruk sürekli büyümez, tahmin dolu takılı kalmaz; hat dönünce görüntü kendiliğinden gelir | **Büyük ölçüde**: yenileme kuralıyla 3 koşunun 2'si tam, birinde bir izleyen yavaş toparlandı; E2'de yinelenir |
| K2 Kurtarma | Paket kaybı, tam karenin kaybı, **son değişikliğin kaybı ve ardından 60 sn duran ekran**, kurtarma sınırının dolması, üç kişi aynı anda; ekran kartıyla ve işlemciyle | %95'i 2 sn içinde düzelir, kalıcı donma ya da eski görüntüde kalma yok | **Geçti**; 60 sn duran ekran ve kurtarma sınırı E2 testlerinde |
| K3 Sohbet sesi | 1, 3, 7 izleyen; başlama, tam kare patlaması, ani daralma; hem kusur hem gecikme | §11 sınırları; daralmada 3 sn içinde toparlanma; ortak daralmada izleyenler tek tek kesilmeden önce hız düşer | **Geçti**; yalnızca ortak hat birden çok daralınca toparlanma 3 sn sınırında, gecikme daha uzun yüksek kalıyor |
| K4 Bit hızı ve kalite | Her ayarda gerçek ağ çıkışı, tam kare boyu, görüntü kalitesi; 30 bildirilen 60 fps yolu | Hesap hızı aşılmaz, aşılırsa tablo düzeltilir | **Geçti**; 720p 15 ölçülmedi |
| K5 Ses-görüntü | Flaş ve bip içeren video, gerçek yakalama, 30 dk | Farkın %95'i ≤ 100 ms, biriken kayma yok | **Geçti** (5 dk) |
| K6 Biçim uyumu | Gerçek SDP ve görüntü düzeyi; **farklı ekran kartlı en az bir alıcı** | Açık görünen her ayar o alıcıda da çözülür | **Yapılmadı**, farklı ekran kartı gerekiyor: E4 |
| K7 İnternet testi | 3–100 Mbps, 10–200 ms gecikme, bir yavaş alıcı, gönderimin hedefe ulaşamaması; ardından çıkan sayıda gerçek paylaşım | O sayıda paylaşımda K3 bozulmaz; iptalden sonra trafik kalmaz | **Geçti**, 28 Mbps tavanla |
| K8 Gizlilik | Atılma, sahip mesajlarının takılıp topluca gelmesi, kilit, durdurma, ses aygıtı değişimi | Yetki kalkınca yeni görüntü ve ses verilmez; onaysız en çok 9 sn. Ağa çıkmış paket geri alınamaz, kalan süre ölçülür | Durdurma **geçti**; atılma, kilit ve aygıt değişimi E2 |
| K9 Arka plan | Oyun açık, paylaşan küçük, izleyen küçük, sağlık raporu kesik, 30 dk | Paylaşım kararlı, sağlıklı izleyen kesilmez | Küçültme **geçti** (5 dk); oyun E4 |

**Yayın sırası: karar verilmedi.** E0 yapıldı; ekran paylaşımının 1.0'a mı, sonraki bir sürüme mi gireceğine sonuca göre kullanıcı karar verir.

## 13. Riskler

| # | Risk | Ne yapılır |
|---|---|---|
| S1 | Kullanıcı seçicide ses anahtarını açmayı unutur | "Ses paylaşılmıyor" uyarısı ve yeniden seçme düğmesi |
| S2 | Uygulama küçülünce ya da oyun öndeyken yakalama/kodlama yavaşlar | Oldu ve düzeltildi (§5.3 yakalama hızı); başka bilgisayarlarda denenecek |
| S3 | Özel tam ekran oyunlar siyah görünür | Kılavuzda "kenarlıksız pencere" önerilir |
| S4 | WebView2 güncellemesi taşıyıcı yöntemini bozar | Her sürümde kendini sınar; bozulursa yalnızca ekran paylaşımı kapanır (§4.4) |
| S5 | Kodlama sessizce işlemciye düşer, oyun kasar | Profil zorunlu, ekran kartı isteği, hız testi (§4.3) |
| S6 | AMD/Intel ekran kartında profil ya da 60 fps yolu farklı davranır | Donanım testi ayarı kapatır; E4'te ölçülür |
| S7 | Zayıf bilgisayarda kodlama oyunu kastırır | Yarı pay, kare hızı izlenir; E4'te eski bir bilgisayarda ölçüm |
| S8 | İnternet testi yanlış yüksek çıkar ya da hat sonradan daralır | Pay bırakılır, hızlı koruma, ortak hız bir kez yarıya iner |
| S9 | İnternet testi birkaç saniye sesi bozar | İlk gecikme artışında durur; ölçülen en kötü yarım saniye %14–15 |
| S10 | Kısa süreli dalgalanma izleyeni gereksiz yere keser | 3 sn uyarı, 10 sn kesme; süreler E4'te ayarlanır |
| S11 | Ses çalışırken görüntü bağlantısı kurulamaz | E4'te oran ölçülür; yüksekse §3.1 yeniden ele alınır |
| S12 | Yeni exe antivirüse takılır | GitHub'da derleme, dağıtmadan önce OpenTIP |
| S13 | Bir güncelleme `restrictOwnAudio`'yu bozar, arkadaşlar kendini yankılı duyar | Ayar her paylaşımda doğrulanır, doğrulanmazsa ses gitmez; ton ölçümü sürümden önce yinelenir |
| S14 | Ses ile görüntü kayar | Taşıyıcı kareler yakalama zamanını taşır; 5 dakikada kayma çıkmadı |
