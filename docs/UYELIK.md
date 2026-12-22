# alp-voice — Üyelik ve Buluşma Sunucusu

> Durum: tasarım (2026-12-18), kod yok · Genel mimari: [MIMARI.md](MIMARI.md)

## 1. Amaç ve sınırlar

İsteyen kullanıcı bir **buluşma sunucusunda** hesap açar, arkadaşlarını bir kez ekler ve sonra arkadaşının odasına tek tıkla girer. Sunucu yalnızca buluşturur; ses bugünkü gibi doğrudan kişiler arasında akar.

- **İsteğe bağlı:** Hesapsız kod yöntemi (MIMARI §5) aynen kalır. Hesabı olmayan uygulama hiçbir buluşma sunucusuna bağlanmaz. Sunucu kapalıyken uygulama açılır, kodla oda kurulur ve katılınır, süren görüşmeler kesilmez.
- **Şifre ve e-posta yok.** Kimlik, uygulamanın ürettiği bir anahtardır.
- **Uygulamaya gömülü sunucu adresi yok.** Adres davet kodundan gelir; isteyen kendi sunucusunu kurar. Adresin gizli kaldığı **varsayılmaz** (alan adı, sertifika kayıtlarından ve her davet kodundan öğrenilebilir); koruma davetli kayıt ve sınırlardır.

**İlk sürümde yok:** yazışma, aynı hesabın iki cihazda birden kullanılması, oda sahibi olmayan arkadaş üzerinden katılma, TURN, web yönetim paneli, hesap dosyasına yerel parola, hesabı başka bir sunucu adresine taşıma, sunucular arası bağlantı.

## 2. Kime neye göre güveniliyor

| İşlev | Sunucuya güveniliyor mu |
|---|---|
| Kayıt, davet hakkı, üye silme, çevrimiçi/oda bilgisi, mesajı ulaştırma | Evet |
| Yenilenen cihaz anahtarını arkadaşlara duyurma, arkadaş listesi yedeğinin **güncelliği** | Kısmen (aşağıda) |
| Bir arkadaşın kim olduğu, adı | **Hayır** — uygulama yerelde sabitler, imza denetler |
| Odaya kimin gireceği | **Hayır** — oda sahibinin uygulaması karar verir |
| Ses | Sunucudan geçmez |

**Sunucuyu ele geçiren biri şunları yapabilir:**
- IP adreslerini, takma adları, arkadaşlık ilişkilerini, kimin ne zaman çevrimiçi/odada olduğunu ve bağlantı bilgilerini (SDP) görür.
- Mesajları engeller ya da geciktirir, hesapları siler, yanlış çevrimiçi/oda bilgisi gösterir.
- Bir anahtar yenilemesini ya da ad değişikliğini henüz görmemiş arkadaşlardan saklar (eski ama gerçek adı göstermeyi sürdürür).
- Klasör kayıpken yapılan kurtarmada **eski** sertifika ya da eski bir arkadaş listesi yedeği verir. Sonuç: yeni anahtarı bazı arkadaşlar reddedebilir (yeniden yenilemek gerekir), çıkarılmış bir arkadaş listede yeniden görünebilir.

**Şunları yapamaz** (kullanıcıların anahtarları ve davet kodları ele geçirilmedikçe): kendini arkadaş olarak ekletmek, bir arkadaşın yerine geçmek ya da ona ait olmayan bir ad göstermek, odaya girmek, sesi dinlemek. Bu iddia "kötü sunucu" testleriyle doğrulanır (§10).

**Klasörü çalan biri** (sunucu dürüst olsa bile) anahtar yenilenene kadar o kullanıcının yerine geçebilir.

**Arta kalan risk:** *Hem* bir kullanıcının klasörü *hem* sunucu aynı saldırganın elindeyse:
- yeni anahtarı henüz görmemiş arkadaşlar kandırılabilir;
- yedek anahtarı yenilemeyle değişmediği için saldırgan arkadaş listesi yedeğini okuyabilir ve sahtesini üretebilir. Bu ancak kullanıcı klasörünü kaybedip listeyi yedekten yüklerse işe yarar; liste onaysız etkinleşmez.

İkisi de kabul edildi. Böyle bir durumda doğru yol yeni hesap açmaktır.

Mesh içinde oda sahibine güven (MIMARI §10.1) değişmez.

## 3. Kimlik

### 3.1 Anahtarlar

| Ad | Ne | Nerede |
|---|---|---|
| **Kurtarma tohumu** | 16 rastgele bayt | Diske yazılmaz; kullanıcıya bir kez kod olarak gösterilir |
| **Ana anahtar** | Ed25519, tohumdan türetilir | Yalnızca bellekte: hesap açma, kurtarma, sunucudan silme sırasında |
| **Hesap kimliği** | Ana açık anahtar (32 bayt) | Herkese açık |
| **Cihaz anahtarı** | Ed25519, rastgele | `alp-voice-data\account.json`, şifresiz |
| **Cihaz sertifikası** | Ana anahtarın imzası: hesap kimliği, cihaz açık anahtarı, **nesil** | `account.json` ve sunucu |
| **Yedek anahtarı** | 32 bayt, tohumdan türetilir | `account.json`; arkadaş listesi yedeğini şifreler |

İki katmanın nedeni: klasör kopyalanırsa ya da çalınırsa kimlik (ve arkadaşların sabitlediği hesap kimliği) değişmeden cihaz anahtarı yenilenebilsin. Aynı anda tek nesil geçerlidir; cihaz listesi, süre ya da iptal listesi yoktur.

Yetki ayrımı: günlük işler cihaz anahtarıyla yapılır. **Anahtar yenileme ve hesabı sunucudan silme ana anahtar ister** (kurtarma kodu girilir); klasörü çalan bunları yapamaz.

### 3.2 Bayt biçimleri

Bunlar yayınlandıktan sonra değişmez; sabit örnekler (test vektörleri) `protocol/` içinde tutulur.

- **Türetme:** `HKDF-SHA256`, salt yok, çıktı 32 bayt, `info` ASCII. Tohumdan: `ALPVOICE/1/master` (Ed25519 tohumu), `ALPVOICE/1/backup`. Davet sırrından: `ALPVOICE/1/invite-token`, `ALPVOICE/1/invite-bind`.
- **Alan dizisi** (imzalarda ve HMAC'te aynı): `"ALPVOICE/1/" || TÜR || 0x00 || (her alan için: u32 büyük-uçlu uzunluk || baytlar)`. Metinler UTF-8; kimlik, anahtar, özet ve rastgele değerler **ham bayt** (Base64 metni değil); nesil ve sıra no u32. TÜR sayesinde bir iş için atılan imza başka işte kullanılamaz.
- **Sunucu adresi** her yerde tek yazımla: küçük harf ASCII alan adı, sonda nokta yok, port 443 ise yazılmaz (`ornek.com`, `ornek.com:8443`). Başka yazım reddedilir, düzeltilmez.
- **Sayılar:** nesil ve sıra no 1'den başlar; 0 geçersizdir, taşma hatadır.
- **Rastgele değerler:** sunucu sorusu 32 bayt; oturum, oda ve deneme kimliği 16 bayt.
- **Sertifika / profil kaydı** = imzalanan alan dizisi || 64 bayt imza. Özetleri bu baytlar üzerindendir.
- **HMAC** = HMAC-SHA256, 32 bayt, kısaltılmaz.
- **Liste yedeği** = 24 bayt rastgele nonce || XChaCha20-Poly1305 çıktısı (16 bayt etiket sonda); ek veri, TÜR `BACKUP` ile alan dizisi (sunucu adresi, hesap kimliği).
- **JSON'da** ikili değerler dolgusuz base64url'dir. Yinelenen alan adı içeren gövde reddedilir.

| TÜR | Anahtar | Alanlar |
|---|---|---|
| `CERT` | ana | hesap kimliği, cihaz açık anahtarı, nesil |
| `DELETE` | ana | sunucu adresi, sunucu rastgele değeri, hesap kimliği |
| `AUTH` | cihaz | sunucu adresi, sunucu rastgele değeri, hesap kimliği, nesil, istek gövdesi |
| `PROFILE` | cihaz | sunucu adresi, hesap kimliği, nesil, sıra no, takma ad |
| `MSG` | cihaz | sunucu adresi, gönderen, gönderenin nesli, alıcı, gövde |
| `BIND` | `K` (HMAC) | sunucu adresi, davet kimliği, davet eden, kullanan, SHA-256(kullananın sertifikası), SHA-256(kullananın profili) |

Gövdeler, iletilen metnin **aynı baytları** olarak imzalanır ve ayrıştırılmadan önce doğrulanır. İmza doğrulaması katıdır (`verify_strict`). İstek gövdesi işlem türünü (`login` / `register` / `recover`), oturum kimliğini ve devralma isteğini içerir.

`CERT` bilerek sunucu adresi taşımaz: hesap ileride başka adrese taşınırsa kimlik korunabilsin. Oturum, `AUTH` ile adrese bağlıdır.

**Sürüm:** Sunucu ilk mesajında desteklediği protokol sürümlerini bildirir; ortak sürüm yoksa uygulama "Uygulamayı güncelle" der. Bilinmeyen alanlar yok sayılır, bilinmeyen mesaj türü düşürülür.

### 3.3 Kurtarma ve anahtar yenileme

**Kod:** `ALPK1.<sunucu adresi>.<32 karakter>`. İlk ve son noktadan ayrılır. Son bölüm, tohum (16 bayt) ile `SHA-256(sunucu adresi || tohum)`'un ilk 4 baytının Crockford Base32 yazımıdır; 4'lü gruplar hâlinde gösterilir, okurken büyük/küçük harf ve tire önemsizdir. Hesap açılırken gösterilir; saklanmadığı için sonra yeniden gösterilemez. Panoya kopyalanınca Windows pano geçmişinde kalabileceği yazılır.

**Akış:**
1. Kod girilir, ana anahtar hesaplanır. Uygulama, girişten önce hesap kimliğiyle sunucudaki en yeni **sertifikayı** ister (gizli değildir; çıplak sayı kabul edilmez) ve ana anahtarla doğrular.
2. Yeni nesil = en büyüğü(yereldeki, sunucudaki) + 1, taşma denetimli. Yeni cihaz anahtarı **önce diske** yazılır, sonra gönderilir; kesilirse aynı istek yinelenir.
3. Giriş her zamanki gibi `AUTH` ile yapılır: yeni sertifika anahtarın **yetkili** olduğunu, yeni cihaz anahtarının imzası ona **sahip olunduğunu** kanıtlar. Sertifika tek başına giriş sağlamaz.
4. Sunucu yeni nesli kaydeder, eski oturumu kapatır, hesabın açık davetlerini iptal eder ve haklarını geri verir. Uygulama da yereldeki bütün davet sırlarını siler; kullanılmış ama henüz tamamlanmamış davetler düşer (o kişinin hesabı kalır, arkadaş koduyla eklenir).
5. Klasör kayıpsa arkadaş listesi yedeği indirilir (§3.5).

**Aynı nesilde farklı anahtar** sunucuda da arkadaşlarda da reddedilir. Sunucu bu durumda elindeki sertifikayı gönderir, uygulama ondan bir yüksek nesille yeniden dener. Çakışma yalnızca arkadaşlarda ortaya çıkarsa (sunucu eski sertifika verdiyse) kullanıcı anahtarını bir kez daha yeniler.

**Kod da kaybolduysa** yönetici hesabı siler ve yeniden davet eder; arkadaşlıklar yeniden kurulur. **Kod başkasının eline geçtiyse** yeni hesap açılır.

**Sunucu geriye dönerse** (yedekten kurulma): girişte, kayıttakinden yüksek nesilli geçerli sertifika kabul edilir. Sunucu hesabı hiç tanımıyorsa yerel hesap **silinmez**; aynı kimlik ve nesil, yeni bir üyelik davetiyle yeniden kaydolabilir.

### 3.4 Arkadaş tarafında sabitleme

Her arkadaş için yerelde hesap kimliği, görülen en yüksek nesil ve onun cihaz anahtarı; ayrıca kabul edilen son profilin adı ve **kendi** `(nesil, sıra no)` çifti tutulur.

- Sertifika yalnızca kimlik eşleşiyor, imza geçerli ve nesil eşit ya da yüksekse kabul edilir. Aynı nesilde farklı cihaz anahtarı reddedilir ve uyarı gösterilir.
- Takma ad yalnızca geçerli `PROFILE` ile ve `(nesil, sıra no)` çifti büyükse değişir; sıra no her nesilde 1'den başlar. Profil, sabitlenmiş güncel nesille imzalı olmalıdır; nesil yükselince eski ad, yeni profil gelene kadar kalır.
- **Nesil yükselince** eski nesle ait bütün bekleyen katılma denemeleri iptal olur ve o anahtarla imzalı hiçbir şey kabul edilmez. Süren ses bağlantısı kendiliğinden kesilmez (kişi görüşme sırasında anahtarını yenilemiş olabilir); oda sahibine bildirilir, isterse çıkarır.
- Aynı adı kullanan iki arkadaş varsa ve yeni arkadaş eklenirken, adın yanında hesap kimliğinin kısa özeti gösterilir.

Sertifika ve profil, girişte arkadaş listesiyle ve değişince bildirimle gelir; sertifika ayrıca her `MSG` zarfında taşınır. Böylece alıcı hangi anahtarla doğrulayacağını her zaman bilir.

### 3.5 Arkadaş listesi yedeği

Liste (§3.4'teki kayıtların tamamı ve listenin tarihi) yedek anahtarıyla şifrelenip (§3.2) her değişiklikte sunucuya tek parça olarak konur. Sunucu içeriği okuyamaz ve değiştiremez, yalnızca eski bir kopyayı verebilir.

Yedek yalnızca klasör kayıpken kullanılır; yerel liste varken sunucudaki yok sayılır. Geri yüklerken tarihi ve içindekiler gösterilir, kullanıcı onaylamadan hiçbiri etkinleşmez. "Klasörüm başkasının eline geçmiş olabilir" seçilirse kişiler **işaretsiz** gelir (klasörü alan, listeye kendini eklemiş olabilir).

## 4. Davet ve arkadaşlık

### 4.1 Kod türleri

`ALPV1`, `ALPU1` ve `ALPA1` aynı biçimdedir (MIMARI §5.2 ve `src/lib/invite/codec.ts`: dolgusuz base64url, ham DEFLATE, veri bölümünün CRC32'si) ve aynı boyut/açma denetimlerinden geçer. Önek her yapıştırma kutusunda tanınır; yanlış yere yapıştırılan kod için doğru yer söylenir.

| Önek | Arayüzdeki ad | Ne yapar |
|---|---|---|
| `ALPV1` | Oda daveti | Bugünkü oda kodu |
| `ALPU1` | Üyelik daveti | Yeni hesap açtırır ve davet edenle arkadaş yapar; davet hakkı harcar |
| `ALPA1` | Arkadaş kodu | Yalnızca mevcut üyeler arasında; davet hakkı gerekmez |
| `ALPK1` | Kurtarma kodu | §3.3 (kendi biçimi) |

`ALPU1`/`ALPA1` içeriği: sunucu adresi, davet edenin hesap kimliği ve nesli, takma adı (yalnızca önizleme), son geçerlilik, 16 baytlık **davet sırrı** `S`. Yöneticinin ilk davetinde davet eden yoktur ve yalnızca hesap açılır.

`S`'den `T` (kullanım belirteci) ve `K` (bağlama anahtarı) türetilir. Davet kimliği `SHA-256(T)`'dir; sunucu önceden yalnızca bunu, kullanılırken `T`'yi görür. `K`'yı **hiç görmez**.

Kodlar tek kullanımlıktır ve 7 gün geçerlidir. Üye olan biri `ALPU1` yapıştırırsa kod harcanmaz, arkadaş kodu istemesi söylenir. Farklı sunucuya ait kod, hesabı olan uygulamada reddedilir.

### 4.2 Akış

```
 Ali (davet hakkı var)          Sunucu                          Veli
 1. S üretir, account.json'a koyar
    davet kimliği, tür, süre ──►
 2. Kodu WhatsApp'tan gönderir ─────────────────────────────►
 3.                                                  anahtarlarını üretir, Ali'yi
                                                     koddaki kimlikle sabitler
                              ◄── T, sertifika, PROFILE,
                                  E = HMAC(K, BIND alanları)
 4. ◄── Veli'nin sertifikası, PROFILE, E   (Ali çevrimdışıysa bekletilir)
    Hepsini doğrular → Veli'yi sabitler ve S'yi siler (tek yazma)
 5. Arkadaşlığı sunucuya bildirir ──► iki tarafta da "arkadaş" olur
```

- `E`; Veli'nin kimliğini, sertifikasını ve adını birlikte bağlar. Sunucu bunlardan birini değiştirirse doğrulama başarısız olur, arkadaş eklenmez ve uyarı gösterilir.
- **Tek kullanım yerelde de uygulanır:** Ali yalnızca dosyasında duran, iptal edilmemiş davetler için kanıt kabul eder; ilk geçerli kanıtla `S` silinir. İptal, `S`'yi hemen siler.
- **Süre, kodun kullanıldığı anda** sunucuda denetlenir. Ali kodu 8. gün görse de, 6. gün kullanılmış davet tamamlanır. Sunucu kanıtı, Ali'nin uygulaması `S`'yi **aynı tarihe** kadar saklar: kodun son geçerliliği + 30 gün. Sunucu daha önce "kullanılmadan kapandı" derse `S` silinir.
- Veli, kodu yapıştırarak Ali'yi **kendi tarafında yetkilendirmiş olur**. Adım 5'e kadar Ali "onay bekliyor" görünür; bu yalnızca sunucunun bildirdiği bir durumdur, güvenlik kararı buna dayanmaz.
- **Sınırı:** Kodu ele geçirip önce kullanan kişi Veli'nin yerine geçer; kodun gönderildiği kanala güvenilir (oda davetiyle aynı varsayım). Ali eklenen kişiyi bildirimde görür ve çıkarabilir.

Arkadaş kodu (`ALPA1`) aynı akıştır, yalnızca 3. adımda hesap açılmaz.

### 4.3 Arkadaşlığın durumu

Yerel liste esastır; sunucudan gelen hiçbir şey listeye kendiliğinden kişi ekleyemez. Uygulama sunucuya kimi arkadaş saydığını bildirir; sunucu yalnızca **karşılıklı** kayıtta çevrimiçi bilgisi verir ve mesaj iletir. Arkadaş çıkarılınca önce yerel kayıt ve bekleyen denemeleri silinir, sonra sunucuya bildirilir (çevrimdışıysa bağlanınca). Süren görüşme kesilmez; oda sahibi ayrıca odadan çıkarabilir.

### 4.4 Davet hakkı

- Üyelik daveti üretme hakkı hesap başına bir sayıdır. Yeni üyede **0**'dır; yöneticide sınırsızdır.
- İlk hesabın daveti sunucuda komutla üretilir ve yönetici hesabını açar.
- Yönetici bir üyeye komutla hak verir. Kimin kimi davet ettiği saklanır; bir üye, istenirse davet ettikleriyle birlikte silinebilir.
- Süresi dolan ya da iptal edilen davetin hakkı geri gelir.

## 5. Kopyalanan klasör ve aynı anda iki bilgisayar

- **Hesap dosyası taşınır:** `account.json` klasörle birlikte gider (USB). Dosyayı alan, hesabı kullanabilir ve bekleyen davet sırlarını görür; bu açıkça kabul edilmiştir.
- **Yeni bilgisayar sorusu:** Hesabın kullanıldığı bilgisayarlar, `HMAC(yerel rastgele tuz, MachineGuid)` olarak `account.json`'da tutulur; **sunucuya gönderilmez**. Bilinmeyen bilgisayarda uygulama sunucuya bağlanmadan önce sorar: "Bu hesap *Ali*'ye ait. Burada kullanılsın mı?" → *Kullan* / *Hesabı bu kopyadan sil*. Bu yalnızca klasörünü zipleyip paylaşan kişinin kazasını önler, güvenlik önlemi değildir.
- **Tek etkin oturum:** Uygulama her açılışta bellekte rastgele bir oturum kimliği üretir.
  - Aynı oturum kimliğiyle yeniden bağlanma eskisini sessizce değiştirir (internet kopup gelmesi).
  - Farklı bir oturum açıksa sunucu `busy` döner ve bağlantıyı kapatır. Uygulama otomatik denemeyi durdurur ve sorar: "Hesabın başka bir yerde açık. Buraya geçilsin mi?" Evet denirse yeni bağlantıda devralma isteğiyle girilir.
  - Eski taraf "Hesabın başka bir yerde açıldı. Sen değilsen anahtarını yenile." uyarısını alır ve kendiliğinden yeniden bağlanmaz. O sırada interneti yoksa, dönünce `busy` alır ve yine durur. Süren görüşmesi devam eder; odası artık arkadaşlara görünmez.
  - Bilgisayar aniden kapandıysa eski oturum en çok 60 sn açık görünebilir; bu sürede soru gereksiz yere çıkabilir.
  - Sunucuda her bağlantının kendi numarası vardır; geç kapanan eski bağlantı yeni oturumun kaydını silemez.
- **Aynı bilgisayarda aynı klasör** zaten ikinci kez açılamaz (`.lock`).

## 6. Arkadaşın odasına katılma

### 6.1 Oda görünürlüğü

Hesabı olan oda sahibi odasını sunucuya bildirir: rastgele oda kimliği, kişi sayısı, katılma kipi. Oda sahipliği her el değiştirdiğinde yeni sahip (hesabı varsa) **yeni** bir oda kimliği üretir. Üyelerin adları sunucuya gönderilmez. Bu bilgi imzasızdır ve yalnızca gösterim içindir; kararı oda sahibinin uygulaması verir.

Katılma kipi: **arkadaşlar doğrudan katılabilir** · **bana sor** · **kapalı** (yalnızca kodla). Varsayılan **arkadaşlar doğrudan katılabilir** (kullanıcı kararı, 2026-12-21); Ayarlar → Hesap'tan ve odadayken değiştirilebilir. Kapalı kipte oda sunucuya bildirilmez (arkadaşlar odada olduğunu görmez).

### 6.2 Mesajlar

Hepsi `MSG` imzalıdır, sunucu yalnızca taşır. Her gövdede sürüm, tür, **oda kimliği** ve **deneme kimliği** (katılanın ürettiği 16 rastgele bayt) bulunur; ikisi de beklenenle aynı değilse mesaj düşürülür.

| Tür | Yön | Ek alan |
|---|---|---|
| `join-req` | katılan → sahip | — |
| `join-wait` | sahip → katılan | — (kullanıcıya soruluyor) |
| `join-no` | sahip → katılan | neden: dolu / reddedildi / kapalı / çok sık |
| `offer` | sahip → katılan | SDP |
| `answer` | katılan → sahip | SHA-256(offer gövdesi), SDP |
| `cancel` | iki yön | — |

### 6.3 Denemenin durumları

Rust her denemeyi `oda, deneme, karşı hesap, karşı nesil, rol, durum, son an, offer özeti` ile tutar. Mesaj yalnızca beklenen durumda kabul edilir; biten deneme yeniden açılamaz.

| Rol | Durum | Beklenen | Süre |
|---|---|---|---|
| Katılan | istek gönderildi | `offer`, `join-wait`, `join-no`, `cancel` | 60 sn |
| Katılan | bekliyor (`join-wait` geldi) | `offer`, `join-no`, `cancel` | 150 sn (sahibin 2 dk'lık sorusu + 30 sn teklif hazırlığı) |
| Katılan | teklif geldi | cevabın hazırlanması, `cancel` | 30 sn |
| Katılan | cevap gönderildi | karşılama, `cancel` | 60 sn |
| Sahip | soruluyor | kullanıcı kararı, `cancel` | 2 dk |
| Sahip | teklif hazırlanıyor | teklifin hazırlanması, `cancel` | 30 sn |
| Sahip | teklif gönderildi | `answer`, `cancel` | 60 sn |
| Sahip | bağlanıyor | `hello`, `cancel` | 60 sn |
| İkisi | bitti | — | — |

Her işlem önce süresi dolmuş denemeleri bitirir; süresi dolmuş deneme, zamanlayıcı henüz çalışmamış olsa da ilerletilemez. `cancel` bağlanma aşamasında da kabul edilir (karşı taraf vazgeçtiyse bağlantı kapanır). Başarı yalnızca bağlanma aşamasından sayılır: sahipte kişi odaya alındığında yeni sayılarla tek işlemde, katılanda karşılama geldiğinde.

**`join-req` gelince sahip sırayla denetler:** (1) gönderen listede onaylı ve sertifikası sabitlenmiş arkadaş mı, imza o sertifikayla geçerli mi (mesajla gelen sertifikaya bakılmaz); (2) oda kimliği şu anki oda mı — değilse "kapalı" cevabı, ayrı ve küçük bir sınırla (dakikada 10); (3) deneme kimliği bu odada bu arkadaştan daha önce görüldü mü — görüldüyse **hiç cevap verilmez** ve hiçbir sınırdan düşülmez; kimlik, sınırlardan **önce** görülmüş sayılır (sınırda düşen isteğin yinelemesi de kota tüketmez, sonradan kabul edilmez; yeniden oynatılan istek gerçek denemeyi bozamaz, başkalarının kotasını tüketemez); (4) bütün arkadaşlar için genel sınır (dakikada 30; aşılırsa cevapsız düşer); (5) bu arkadaşın hız sınırı (dakikada 5; aşılınca dakikada en çok bir kez "çok sık", gerisi cevapsız; bu kayıt kabul kayıtları pencereden çıksa da bir dakika kalır); (6) kip izin veriyor mu; (7) yer var mı — üyeler, bekleyen davetler ve bekleyen katılmalar, **yeni istek dahil** 8'i aşmamalı. Denetim ve yer ayırma tek işlemdir; deneme bitince yer bırakılır. Aynı arkadaşın önceki denemesi ancak yeni istek bütün denetimleri geçerse biter (aynı anda tek deneme). Sunucu iki isteğin sırasını değiştirirse eski istek yenisini bitirebilir; bu yalnızca hizmeti engeller, sunucu mesajı düşürerek de engelleyebilir.

Yetki her geçişte yeniden denetlenir: imza kilitsiz doğrulanır, sonra durum kilidi altında arkadaşın hâlâ onaylı olduğu ve sabitlenmiş sertifikanın aynı olduğu yeniden bakılır. Her deneme açıldığı sunucu oturumunu ve karşı tarafın sertifika özetini saklar; her geçiş önce süren denemeleri denetler: arkadaşın sabitlenmiş sertifikası artık o değilse ya da deneme başka oturumda açıldıysa deneme biter. Oturum numaraları uygulama açık kaldıkça tekildir. Mesajlar yalnızca üretildikleri sunucu oturumunda ve hesapla gönderilir; denemeye bağlı mesaj, deneme bittiyse ya da süresi dolduysa gönderilmez. Bu son denetim bağlantı katmanında, hız beklemesinden sonra, çerçeve yazılmadan hemen önce yapılır; depo ve disk işlemlerini beklemez, yalnızca katılma durumunun kısa kritik bölümünü bekler: son denetimden önce iptal edilmiş ya da geçerliliğini yitirmiş teklif bağlantıya verilmez; gönderimine başlanmış mesaj geri alınamaz. Yetki değişiklikleri (arkadaş çıkarma, onay, sertifika) her depo yazımında, kilit bırakılmadan süren denemeleri bitirir; yetki kaldırma işlemi tamamlandıktan sonra son denetimden geçen bağlı mesaj olmaz. Gönderim sırası sınırlıdır (64); dolarsa bağlı mesajın denemesi hemen biter.

Oturum içindeki bütün istekler bağlantı başına sunucunun sınırlarının altında tutulur (giriş el sıkışması birkaç çerçevedir, ayrıca sayılmaz) (saniyede 8, art arda 24; 4 KB üstünde saniyede 0,8, art arda 8). Bekleyen çerçeve varken gelen mesajlar, zamanlayıcılar ve kullanıcı eylemleri işlenmeye devam eder.

Arkadaş listesinden gelen kişi, bağlantısından `hello` gelince hemen üye yapılmaz: arayüz Rust'a "odaya alındı"yı (kişiyi içeren görüntüyle) gönderir ve kabulü bekler; ancak kabul gelirse üye olur, karşılanır ve sesi aktarılır. Kabul beklerken alınan görüntülerde kişi bekleyen kabul olarak sayılır; kabul başarısız olursa, henüz gönderilmemiş görüntülerden de düşülür (gönderim anında çözülür), böylece başka bir bekleyen katılma yersiz yere "oda dolu" ile bitmez. Rust kabul etmezse ya da sonuç belirsizse (deneme süresi doldu, arkadaş çıkarıldı, oturum değişti, IPC hatası) bağlantı kapatılır, deneme Rust'ta da iptal edilir (bitmişse etkisizdir) ve güncel görüntü gönderilir. Bekleyen kabuller odaya aittir; oda bitince başarısız sayılır (kuyruktaki eski görüntüler de buna göre çözülür) ve sonradan gelen sonuçları yok sayılır. Belirsiz sonuçtan sonraki iptal aynı sıra adımında beklenir; iptal de ulaşmazsa son temizlik Rust'taki deneme zaman aşımıdır. Kip değişikliği etkiyi beklemeden hemen bildirilir. Yerel kip, Rust'a ulaşmasını beklemeden yeni adımlar için geçerlidir: kapalıya geçiş süren bütün arkadaş denemelerini (sorular, bağlananlar, kabul bekleyenler) arayüzde hemen bitirir, sonradan açmak onları geri getirmez; kapalıyken gelen soru ve teklif istekleri reddedilir. "Sor"dayken yalnızca sahibin kabul ettiği sorular için teklif hazırlanır: Rust kipi henüz almadan eski "açık" kiple doğrudan kabul ettiği istekler reddedilir (arkadaş yeniden isterse sorulur); bağlantısı kurulmaya başlamış denemeler sürer. Yerelde biten (iptal, ret, süre, kabul tamamlandı) her deneme biten sayılır: aynı numaralı geç olaylar yeni bir şey başlatmaz (numaralar süreç boyunca tekil; liste oda bitince de korunur). Kalan sınır: yeni odada, eski odanın bitişi henüz gelmemiş bir denemesine ait geç bir soru ya da teklif isteği kısa süre kart açabilir ya da bağlantı hazırlatabilir; bitiş gelince kapanır ve Rust eski numaranın komutlarını reddeder (olaylara sahiplik dönemi eklemek ileride daha temiz çözüm). Kabul kararı komutu hata döndüğünde teklif isteği zaten geldiyse karar işlenmiş sayılır. Rust'taki katılma komutları ağ beklemez, her zaman sonuçlanır; bildirim sırası donmaz.

Kesinleşmeden iki yönde de ses gitmez: sahip sesini bağlantıya boş gönderici ile ekler (`attachHeld`), katılan da cevabında kendi göndericisini boş bırakır (`makeAnswer(..., hold)`); sahipte kabul tamamlanınca, katılanda karşılama gelince parça verilir (`releaseSend`; bu sırada mikrofon değişirse son parça). Verilemezse kullanıcıya söylenir. "Sor" kipinde kabul edilen soru, Rust'ın teklif isteği gelene ya da deneme bitene kadar yer tutar; kart bu sırada karar verilemez. Yer sayımı tek işlevdedir (`seatsUsed`). Yinelenen ya da biten denemeye ait geç olaylar denemeyi yeniden açmaz. Olay gelmese de sorular (süre + pay) ve bağlantılar (koruma süresi) arayüzde temizlenir. Oda bildirimi iki kez başarısız olursa kullanıcıya söylenir ve artan aralıklarla (en çok dakikada bir) yeniden denenir. Katılanın tarafında karşılama gelince deneme biter; geciken komut sonuçları başarılı odayı bozmaz. Bağlantı hataları günlüğe ve ekrana yazılmadan önce SDP satırları ve adresler gizlenir. Odaya alma ile oda bildirimleri arayüzden tek sırada, her biri öncekinin cevabını bekleyerek gelir; her biri değişikliğin olduğu andaki değişmez görüntüyü (sıra numarası, sahiplik dönemi, kişiler, kodla bekleyen davetler, kip) taşır. Böylece odaya alınan kişiyi içeren ilk görüntü odaya almanın kendisidir ve ardışık değişiklikler birbirini yutmaz. Odaya alma yalnızca daha yeni sıra numaralı sayılarla kabul edilir (eski bildirim başarı sayılmaz, yer ayrılı kalır). Rust bir görüntüyü kabul etmezse arayüz güncel görüntüyü bir kez hemen, sonra bir sonraki değişiklikte yeniden gönderir. Oda bildirimi geçici hatalarda bırakılmaz: artan aralıkla (en çok 30 sn) yeniden denenir, yeni bir değişiklik beklemeyi keser.

Kip değişince: **kapalıya** geçişte süren bütün denemeler biter ve karşı tarafa `cancel` gider; açık ↔ bana sor geçişi süren denemeleri değiştirmez (soruda bekleyen deneme kendiliğinden kabul edilmez). Kodla davet ve tek tıkla katılma aynı anda son yere gelirse (arayüz yeni sayıları bildirdiğinde sınır aşılırsa) en yeni bekleyen katılma "oda doldu" ile biter.

Deneme kimlikleri oda boyunca arkadaş başına en çok 200 tane hatırlanır (sınırda düşenler dahil); dolarsa o arkadaşın istekleri bu odada sessizce düşer (kod yöntemi sürer).

Oda kapanınca, sahiplik değişince, arkadaş çıkarılınca, onayı kalkınca ya da nesli yükselince ilgili bütün denemeler biter. Sunucu oturumu değişince (yeniden bağlanma) süren bütün denemeler biter; oda yeni oturumda yeniden bildirilir. Bu klasördeki hesap değişince (açma, kurtarma, silme) süren oda yeni bir kimlik alır ve görülen deneme kimlikleri ile hız kayıtları silinir; yeni kimlik üretilemezse eski oda kullanılmaz: denemeler biter, oda bırakılır ve o sahiplik dönemi yeniden açılmaz (yeni dönemde yeni kimlikle açılır). Doğrudan yeni sahiplik dönemine geçerken kimlik üretilemezse de aynısı olur. Oda bildirilemese de sahiplik sürer: sahipken katılma isteği atılamaz ve sahip olununca süren katılma denemesi biter. Bağlantı koptuğunda yerel geçişler (odaya alındı/karşılandı) yeni `ready`'ye kadar sürebilir; ağ gönderimi ise her zaman gerçek oturuma bağlıdır. Kötü sunucu, önceki bağlantıda iletmediği geçerli bir isteği yeni bağlantıda ilk kez iletebilir: isteğin tazeliği oturuma değil oda kimliğine bağlıdır. Soru penceresi açıkken bunlardan biri olursa pencere kapanır.

**Tekrar oynatma:** Saatlere dayanılmaz. İstek o odanın rastgele kimliğine bağlıdır ve bir kez kabul edilir; teklif katılanın yeni deneme kimliğini, cevap teklifin özetini taşır. Süreler her tarafta kendi sayacıyla ölçülür.

SDP'deki DTLS parmak izi imzanın kapsamında olduğu için kurulan ses bağlantısı da doğrulanmış olur; doğrulanan SDP değiştirilmeden o denemenin bağlantısına verilir ve bugünkü denetimlerden (MIMARI §5.2) ayrıca geçer. Doğrudan bağlantı kurulamayan ağlarda (simetrik NAT) sonuç bugünküyle aynıdır ve açık bir mesajla söylenir.

## 7. Uygulama tarafı

**Rust:** hesap dosyası, anahtarlar, imza, arkadaş listesi, sunucu bağlantısı, katılma izni. **WebView:** ekranlar ve WebRTC. Özel anahtarlar arayüze geçmez. Kurtarma ve davet sırları yalnızca kullanıcıya gösterilecek ya da kullanıcının yapıştırdığı **kod** olarak, o ekran açıkken geçer; günlüğe ve WebView depolamasına yazılmaz. CSP değişmez (arayüz dışarıya bağlanamaz).

- Arayüze genel bir "şunu imzala" komutu verilmez. Komutlar amaca özeldir (ör. `join_request(arkadaş)`, `submit_offer(deneme, sdp)`); alıcıyı, odayı ve deneme durumunu Rust bilir ve denetler.
- Bağlantı: yalnızca `wss://<adres>/ws`, TLS Windows'un sertifika deposuyla (schannel), yönlendirme yok. IP, kullanıcı adı, yol reddedilir. Hesap açmadan önce adres gösterilir ve sunucunun neleri göreceği yazılır. Şifresiz `ws://localhost` yalnızca test derlemesinde.
- Kopunca artan aralıkla yeniden bağlanır (1 sn → 60 sn, rastgele sapmalı). Ayarlarda "Sunucuya bağlan" kapatılabilir (çevrimdışı görünme).
- `account.json` şema sürümü taşır; atomik ve diske boşaltılarak yazılır. Okunamayan ya da daha yeni sürümlü dosyanın üzerine **asla** yazılmaz. Veri klasörü geçiciyse (yazılamayan klasör) hesap açılamaz.
- Klasör başına tek hesap, tek sunucu.
- Takma ad: en fazla 32 karakter, kontrol ve yön karakterleri yok (bugünkü kural); ortak paket ve arayüz aynı kuralı uygular.

## 8. Sunucu

### 8.1 Program

`server/` altında tek Rust programı (axum, SQLite). İmza, kod ve mesaj biçimleri uygulamayla ortak `protocol/` paketindedir.

**Bağlantı başlangıcı:** sunucu `hello {sürümler, rastgele değer}` gönderir; istemci `AUTH` imzalı isteğini gönderir (yeni nesilli sertifika da aynı istekle gelir, §3.3); sunucu `ready`, `busy` ya da hata döner. Rastgele değer o bağlantıya özeldir ve bir kez kullanılır.

**Saklanan:** hesap kimliği, sertifika, profil, kimin davet ettiği, davet hakkı, açık davetlerin kimliği/türü/süresi, bekleyen arkadaşlık kanıtları, kimin kimi arkadaş saydığı, şifreli liste yedeği. **Saklanmayan:** IP adresi, son görülme, görüşme geçmişi, SDP. Çevrimiçi/oda bilgisi yalnızca bellektedir. Alıcı çevrimdışıysa `MSG` bekletilmez, gönderene söylenir.

**Sınırlar (ayar dosyasından değişir):**

| Sınır | İlk değer |
|---|---|
| Toplam üye / üye başına arkadaş / açık davet | 100 / 100 / 20 |
| Kimliği doğrulanmamış bağlantı: toplam / IP başına / süre | 30 / 5 / 5 sn (IPv6'da /64 öneki tek IP sayılır) |
| Kimliği doğrulanmış bağlantı | hesap başına 1 |
| Mesaj boyutu: doğrulama öncesi / `MSG` / yedek / diğerleri | 4 KB / 32 KB / 64 KB / 4 KB |
| Mesaj hızı: genel / 4 KB üstü | saniyede 10 (birikme 30) / saniyede 1 (birikme 10) |
| Gönderim kuyruğu: bağlantı başına / toplam | 256 KB / 24 MB; aşan bağlantı kapatılır |
| Yoklama / zaman aşımı | 25 sn / 60 sn |

Doğrulanmamış bağlantılar ayrı havuzdadır; dolması üyelerin açık oturumunu etkilemez. 32 KB, gerçek SDP boyutları ölçülerek doğrulanacak (çok sayıda sanal ağ bağdaştırıcısı olan bilgisayar dahil).

### 8.2 Yönetim

Yönetim internete açık WebSocket'in parçası değildir. Aynı programın komutları (`alp-voice-server admin <komut>`), çalışan sunucuya `/data` içindeki Unix soketinden (yalnızca servis kullanıcısına açık) bağlanır; böylece silinen üyenin oturumu hemen kapanır. Sunucuyu başkaları da kuracağı için komutlar İngilizcedir: `first-invite` (ilk davet), `members` (üyeler), `grant <üye> <sayı>` (davet hakkı), `delete <üye> [--with-invitees]` (sil, davet ettikleriyle birlikte, özyinelemeli), `status` (durum), `backup` (yedek). `<üye>`, `members` çıktısındaki kimliğin en az 4 karakterlik tekil başıdır. Windows'ta yalnızca yerel geliştirme için soket yerine named pipe kullanılır.

Ayarlar ortam değişkenleriyle verilir (Docker Compose `.env`): zorunlu olan yalnızca `ALP_ADDRESS` (kanonik adres); `ALP_LISTEN`, `ALP_DATA`, `ALP_TRUSTED_PROXIES`, `ALP_PROXY_HEADER` ve üye/arkadaş/davet/bağlantı sınırları isteğe bağlıdır.

### 8.3 Kurulum ve izolasyon

- Docker: ayrı ağ, root olmayan kullanıcı, salt okunur dosya sistemi (yalnızca `/data` yazılabilir), `cap_drop: ALL`, `no-new-privileges`, 128 MB RAM, 0,5 CPU, süreç sınırı, günlük boyutu sınırı, otomatik yeniden başlatma, sağlık denetimi.
- Port yalnızca `127.0.0.1`'e açılır; TLS mevcut ters vekildedir, ayrı alt alan adıyla. Vekilde WebSocket yükseltmesi, 60 sn'den uzun boşta kalma süresi, IP başına bağlantı sınırı ve bu alt alan adı için erişim günlüğünün kapatılması ayarlanır. İstemci IP'si vekilin başlığından yalnızca ayarda belirtilen vekil adresinden gelirse alınır.
- SQLite WAL kipinde. Sunucu her gün kendi içinde tutarlı yedek alır, 7 tane saklar; elle alınanlar ve geri yükleme öncesi kopyalar 7 gün sonra silinir. VPS dışına kopyalamak yöneticinin işidir. Geri yükleme sunucu dururken `alp-voice-server restore <dosya>` ile yapılır: yedek önce denetlenir (bütünlük, şema), bozuksa hiçbir şey değişmez; o anki veritabanı saklanıp WAL'ı dosyaya işlendikten sonra tek `rename` ile değiştirilir. Veri klasörünü aynı anda tek süreç kullanır (sunucu ya da geri yükleme; işletim sistemi kilidi). Okunamayan bir veritabanının ham dosyaları `damaged-…` klasöründe kalır, otomatik silinmez.
- **Sınırı:** Aynı makinedeki başka bir site root yetkisiyle ele geçirilirse konteyner korumaz. O durumda da §2'deki "yapamaz" listesi geçerlidir.
- Ölçüm (2026-12-22, yerel WSL, 128 MB / 0,5 CPU sınırıyla, Caddy ve TLS üzerinden): 100 üye, hepsi birbirinin arkadaşı, 10'u hiç okumuyor, 90 kişi 1,5 saniyede bir oda durumu değiştiriyor: kopma yok, sunucunun en yüksek belleği 29 MB, CPU en çok ~%40 (tek çekirdeğin). Saniyede ~22 bin iletilik aşırı yükte bellek 63 MB'ı geçmedi, kuyruğu dolan bağlantılar kapatıldı. VPS'te (2026-12-22, B kurulumu, nginx ve Cloudflare arkasında) boşta 1,4 MB bellek, ilk derleme 201 saniye; IP başına sınır IPv4 ve IPv6 ile dışarıdan doğrulandı. Yük testi VPS'te yapılmadı.

### 8.4 Herkes kendi sunucusunu kurabilir

Repoda hiçbir sunucu adresi, alan adı ya da anahtar bulunmaz; projenin sahibinin sunucusu da dahil. Her sunucu kendi arkadaş grubuna hizmet eder, sunucular birbirini tanımaz.

- **Hazır kurulum iki biçimde gelir:**
  - **Tek başına:** Docker Compose dosyası, sunucuyla birlikte Caddy'yi çalıştırır. Caddy, Let's Encrypt sertifikasını kendisi alır ve yeniler. Sunucu internete çıkışı olmayan iç ağdadır; istemci IP'sini yalnızca Caddy'nin sabit adresinden kabul eder. Kurana düşen iş: alan adı kaydını VPS'e yönlendirmek, `.env` dosyasına alan adını yazmak, `docker compose up -d --build`, sonra `first-invite` komutu.
  - **Mevcut ters vekilin arkasında:** Sunucu yalnızca `127.0.0.1`'e açılır, TLS'i makinedeki nginx/Caddy/Traefik verir (§8.3). Yaygın vekiller için örnek ayar verilir.
- **Kurulum rehberi** (`server/README.md`, İngilizce): gereksinimler (genel IP'li bir Linux makine, alan adı, 80/443 portları, Docker), adım adım kurulum, ilk davet, yedek alma ve geri yükleme, güncelleme, kaldırma, sunucunun gördüğü veriler. Ana README'den bağlantı verilir; uygulamanın üyeliksiz de tam çalıştığı orada açıkça yazılır.
- Sunucuyu kuran kişi kendi sunucusunun yöneticisidir; ilk davet hakkı yalnızca onda olur.
- Rehberdeki her adım, temiz bir makinede baştan sona denenerek doğrulanır.

## 9. Gizlilik

Hesap açmadan önce ve README'de yazılır: sunucu IP adresini, takma adı, arkadaşlıkları, çevrimiçi/oda durumunu görür; sesi görmez ve görüşme kaydı tutmaz. Hesap, kurtarma koduyla uygulamadan ya da yönetici tarafından silinebilir; kayıtlar yedekler yenilendikçe, normalde 7 günde çıkar (VPS dışına alınan kopyalar hariç). Arkadaşlar, katılınca birbirinin IP adresini görebilir (bugünküyle aynı). **Tek tıkla katılmada** bağlantı bilgisi (SDP) sunucunun üzerinden geçer: imzalıdır, sunucu değiştiremez ama **okuyabilir**; SDP'de iki tarafın IP adresleri (yerel ağ adresleri dahil) bulunur. Kodla davette bu bilgi sunucuya hiç gitmez. Bu, hesap açmadan önce ve README'de yazılır. Sunucu SDP'yi saklamaz (§8.1). Sunucunun önünde bir CDN varsa (ör. Cloudflare, vekil kipinde) TLS orada açılır: CDN de sunucunun gördüklerini görebilir; kılavuz, sunucuyu kuranın bunu üyelerine söylemesini ister.

## 10. Testler

- **Ortak paket:** imza, türetme ve kod biçimleri için sabit örnekler; bozuk girdi testleri.
- **Sunucu:** kayıt, davet hakkı, tek kullanım (aynı anda iki kullanım dahil), süre, oturum devri, geç kapanan eski bağlantı, silme, yedekten dönme, sınırlar (yavaş alıcıyla kuyruk dolması dahil).
- **Kötü sunucu:** testte sunucunun yerine geçen program şunları dener ve uygulamanın reddettiği doğrulanır: davet edilenin kimliğini, sertifikasını ya da adını değiştirme; aynı daveti ikinci kişiyle kullanma; iptal edilmiş davetin kanıtını gönderme; arkadaş ekleme; takma ad değiştirme/yer değiştirme; SDP değiştirme; eski istek/teklif/cevap/iptal/ret mesajını yeniden gönderme; iptalden sonra geciken cevap; eski nesil sertifika; aynı nesilde farklı anahtar; en büyük nesil ya da sıra no; bozuk ya da başka hesaba ait liste yedeği; giriş isteğini başka imza için kullanma.
- **Uçtan uca:** iki gerçek uygulama ve yerel sunucuyla davet → arkadaşlık → tek tıkla katılma → ses; sunucu kapatılınca görüşmenin ve kod yönteminin sürmesi; klasör kaybı ve kurtarma.
- **Ölçüm:** 100 bağlantıda ve yavaş alıcılarla bellek ve CPU.

## 11. Uygulama sırası

1. Bu doküman
2. `protocol/` ve `server/`, testleriyle (yerelde)
3. Uygulamada hesap, anahtarlar ve sunucu bağlantısı
4. Arayüz (taslaklardan kullanıcı seçer)
5. Tek tıkla katılma, kötü sunucu ve uçtan uca testler
6. Kurulum paketi (iki Compose biçimi) ve `server/README.md`; temiz makinede deneme; VPS'e kurulum, ölçüm
7. Arkadaşlarla test, ardından 1.0
