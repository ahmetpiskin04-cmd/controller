# Controller — Kurulum ve kullanım rehberi

Bu rehber, sesli asistanı telefona kurarken ve günlük kullanırken ihtiyaç duyacağın her şeyi tek yerde toplar.

## Parçalar (kim nerede çalışır)

| Parça | Nerede | Ne yapar |
|---|---|---|
| **Hub** (`server.js`) | Yedek telefonda (Termux) | Komutları anlar, yapay zekâya sorar, sesi üretir/önbellekler |
| **Ajan** (`agent/agent.js`) | Bilgisayarda (görev: `EvimAgent`, port 3100) | Bilgisayarı yönetir: uygulama, ses, ekran, kilit |
| **Uygulama** (APK) | Konuştuğun telefonda | "Hey Jarvis" dinler, komutu hub'a yollar, cevabı okur, telefon işlerini yapar |

Anahtarlar projede değil, bilgisayarda `%USERPROFILE%\.evim\` içinde (OneDrive'a gitmez): `nvidia-key.txt`, `evren-key.txt`, `gemini-key.txt`, `agent.json`, imza dosyaları.

## Kurulum sırası

1. **Bilgisayar:** ajan çalışıyor olmalı (`netstat -ano | findstr :3100` bir satır göstermeli). Çalışmıyorsa Görev Zamanlayıcı'dan `EvimAgent`'i başlat.
2. **Hub telefonu:** uygulamada *Bilgisayar sekmesi → Uygulama güncellemesi → Güncelle*. Hub kendini yeniler ve yeniden açılır (`~/evim/run.sh` döngüsü).
3. **Konuştuğun telefon:** `%USERPROFILE%\evim-phone-update\controller.apk` dosyasını kur (USB / Quick Share). Eski sürümün üzerine kurulur, PIN'i yeniden isteyebilir.
4. Uygulamayı aç → PIN → **Ayarlar** sekmesi.
5. **Ayarlar'da sırayla:**
   - *Sesle uyandır* → aç (mikrofon ve bildirim iznini ver).
   - *Telefon kontrolü → İzin ver* (yalnızca "telefonun ekranını kapat" için; ekranı kilitleme yetkisi).
   - *Rahatsız etme izni → İzin ver* (açılan listede Controller'ı seç).
   - *Sohbet modu* açık kalsın (tek "Hey Jarvis" sonrası konuşmaya devam eder).
6. **Pil kısıtlamasını kaldır** (en önemlisi, yoksa telefon dinlemeyi öldürür):
   - Android ayarları → Uygulamalar → Controller → Pil → **Kısıtlamasız** (Xiaomi: *Pil tasarrufu → Kısıtlama yok*; ayrıca *Otomatik başlatma* izni).
   - Son uygulamalar ekranında Controller'ın kartını kilitle (asma kilit simgesi).
   - *Takvim izni → İzin ver* ("bugün takvimimde ne var" için, yalnızca okuma).
   - *Konuşmayı kesme* açık kalsın (cevap okunurken "Hey Jarvis" dersen susar).
7. İlk gün **Ayarlar → Çevrimdışı ses paketi**'ni başlat (bilgisayar açıkken; internet kesilirse erkek ses yine konuşsun).

## İlk deneme listesi (5 dakika)

"Hey Jarvis" de, bipten sonra sırayla:
`saat kaç` · `sesi yüzde otuz yap` · `el fenerini aç` · `10 saniye sonra hatırlat` · `alışveriş listesine süt ekle` · `listemde ne var` · `telefonun ekranını kapat` · `sağ ol`

Bir şey çalışmazsa aşağıdaki "Sorun giderme"ye bak.

## Komut örnekleri

- **Bilgisayar:** `film modunu aç` · `parlaklığı yüzde 40 yap` · `mavi ışığı aç` · `ekranı kapat` · `discordu aç` · `chrome'u kapat` · `diskte ne kadar yer var` · `masaüstünü göster` · `ekran görüntüsü al` · `pencereyi sola yasla` · `bilgisayarı kilitle` · `bilgisayarı kapat` (onay sormaz; 5 saniye gecikmeli kapanır, hemen `iptal et` dersen durur)
- **Telefon:** `telefonun ekranını kapat` · `el fenerini aç/kapat` · `telefonun sesini kıs` · `pil ne durumda` · `rahatsız etme modunu aç`
- **Zaman:** `yarın sabah 7 buçukta alarm kur` · `alarmlarım neler` · `alarmı iptal et` · `20 dakika sonra çamaşırları hatırlat` · `pomodoro başlat` · `zamanlayıcıda ne kadar kaldı`
- **Liste/not:** `alışveriş listesine süt ve ekmek ekle` · `listemde ne var` · `listeden süt çıkar` · `not al: …` · `notlarımı oku`
- **Rutinler:** `günaydın` · `iyi geceler` · `çıkıyorum` · `eve geldim` · `ders çalışıyorum` · `oyun oynayacağım` · `bugünün özeti` · `şehrimi İzmir yap`
- **Bilgi:** `yarın hava nasıl olur` · `dolar ne kadar` · `20 dolar kaç lira` · `5 mil kaç kilometre` · `12 çarpı 5` · haber/spor/Vikipedi soruları (yapay zekâ)
- **Sohbeti bitir:** `sağ ol`, `teşekkürler`, `görüşürüz`, `bu kadar`

## Kendiliğinden haber verme, öğrenme, yedek

- **Uyarılar:** sunucu 2 dakikada bir bilgisayarın diskini/belleğini ve robotun hata durumunu izler; telefon dakikada bir sorar. Yeni uyarı bildirim olur, 08:00-23:00 arası sesli de söylenir (komut konuşması sürerken söylemez). Aynı uyarı 3-12 saat tekrarlanmaz.
- **Öğrenilmiş komutlar:** yapay zekânın cihaz işlemine çevirdiği cümleler (`learned.json`, en çok 300) bir daha söylenince yapay zekâya gitmeden ~3 ms'de çalışır; internet yokken de.
- **Yedek:** her gün listeler, notlar, öğrenilmiş komutlar ve ayarlar `backups/<tarih>/` klasörüne kopyalanır (son 7 gün), hub klasöründe.
- **Liste ve notlar:** Ayarlar → *Liste ve notlar* bölümünden görüntüle, ekle, sil.
- **Rutinleri özelleştirme:** `hub.json` içine ekle, örn. `"routines": { "leaving": ["screens_off", "media_pause", "pc_lock"], "arriving": ["screens_on", "scene_normal"] }`.
  Rutinler: morning, night, leaving, arriving, study, play. Adımlar: `screens_off`, `screens_on`, `media_pause`, `robot_start`, `robot_dock`, `robot_pause`, `pc_lock`, `pc_sleep`, `scene_film|game|work|night|normal`, `volume_40`, `brightness_70`. Bilinmeyen adım yok sayılır.
- **Takvim:** `bugün takvimimde ne var`, `yarın toplantım var mı`.

## Arama ve mesaj

- **İzin:** Ayarlar → *Arama ve mesaj izinleri → İzin ver* (rehber, arama, SMS, arama geçmişi; hepsi tek seferde sorulur).
- **Komutlar:** `anneyi ara` · `ahmet'i ara` · `anneme mesaj gönder geç kalacağım` · `anneye mesaj gönder` (sonra "ne yazayım?" diye sorar) · `son aramalarım` · `cevapsız aramalarım var mı`.
- **Güvenlik:** kişi eşleştirme telefonun içinde yapılır, rehber sunucuya/yapay zekâya gitmez. **Varsayılan olarak onay sormaz**: "anneyi ara" deyince arar, "anneme mesaj gönder …" hemen gönderir. Onay istersen Ayarlar → *Aramadan önce onay sor*'u aç ("Anne aranacak. Onaylıyor musun?" → "evet"). Birden fazla eşleşmede "Hangisi?" diye sorar. 112/110/155 gibi acil numaralar ve "polis/ambulans" sesle aranmaz. Misafir PIN'inde kapalı. Hub'a ulaşılamasa da arama çalışır.
- **Uygulama ekranı açıkken** (mikrofon düğmesi) doğrudan aramak yerine çeviriciyi/mesaj ekranını önceden doldurup açar, sen dokunursun.
- Mesaj varsayılan SIM'den gider; 3 parçaya kadar uzun mesaj desteklenir.

## Hub ulaşılamazsa, izleme, misafir, zamanlama

- **Çevrimdışı mod:** Telefon hub'a ulaşamazsa yalnızca telefonun kendi işlerini (alarm, zamanlayıcı, fener, ses, pil, ekran kilidi, rahatsız etme, takvim) uygulamanın içi anlar; cevabı telefonun sesi okur. PC/yapay zekâ komutları "Sunucuya ulaşamadım" der. (`LocalCommands.java`; sunucudaki kurallarla aynı olduğu `tests/offline.test.js` ile doğrulanır.)
- **Sunucu izleme:** Hub 10 dakika ulaşılamazsa bildirim verir, dönünce haber verir.
- **Eve gelince otomatik** (Ayarlar'dan aç, varsayılan kapalı): ev ağı adresi 20 dakikadan uzun süre ulaşılamadıktan sonra yeniden ulaşılırsa "eve geldim" rutini çalışır.
- **Hızlı ayar karosu "Asistan":** bildirim çubuğunu aşağı çek → kalem simgesiyle "Asistan"ı karolara ekle. Dokununca uyandırma cümlesi beklemeden dinler (sesle uyandırma açıksa).
- **Zamanlanmış rutinler:** sesle: `her sabah 7de günaydın rutinini çalıştır`, `her hafta içi akşam 11de iyi geceler`, `zamanlanmış rutinler neler`, `zamanlanmış rutinleri sil`. Ya da `hub.json` → `"schedules": [{ "at": "07:00", "days": [1,2,3,4,5], "say": "günaydın" }]`. Cevap telefona sesli haber olarak gider.
- **Misafir PIN:** Ayarlar → Misafir PIN. Misafir yalnızca saat, hava, medya, ses, parlaklık ve mod gibi zararsız sesli komutlar verebilir; ayarlar, bilgisayar gücü, uygulama, telefon ve liste yok.
- **Pil:** dinleyici ses eşiğini ortam gürültüsüne göre kendisi ayarlar (buzdolabı/TV/fan tanıyıcıyı çalıştırmaz); uyarı/takvim yoklaması 2,5 dakikada bir; art arda iki cümle anlaşılmazsa sohbet bitirilir. Ayarlar → *Gece dinlemeyi kapat (01:00-07:00)* ile geceyi kapatabilirsin. Ayarlar → Tanı'daki "Dinleyici" satırı tanıyıcının ne kadar çalıştığını gösterir.
- **Tanı:** Ayarlar → Tanı: son 40 komut (ne anlaşıldı, kaç ms, hangi yol), anahtarların ve bilgisayarın durumu.
- **Anahtar yedeği:** günlük yedek anahtar dosyalarını da içerir (hub klasöründe, 7 gün). Asıl kopyalar bilgisayarda `%USERPROFILE%\.evim\` içinde.

## Cevap sırası (nasıl düşünür)

1. Kısa ve net komutlar (≤5 kelime) **kuralla anında** çalışır (`hub.json` → `"fastPath": false` ile kapatılır).
2. Serbest cümleler **Nemotron** (NVIDIA) modeline gider; takılırsa mistral-large-4 / gpt-oss de yarışır; hepsi başarısızsa **Gemini**; o da olmazsa **yerel kurallar**.
3. Alarm, zamanlayıcı, hesap, birim, kısa liste işleri her zaman kuralla (yapay zekâ saatleri yanlış çevirebiliyor).
4. Ses: **EVREN** (erkek "emre") → Edge → Piper → telefonun sesi.

## Güncelleme

- **Hub / web arayüzü:** uygulamadan *Bilgisayar → Uygulama güncellemesi* (bilgisayardaki ajan dosyaları imzalı sunar).
- **APK:** yeni `controller.apk` kurulur; sürüm numarası uygulamada ve `app/build.gradle` içinde.
- **Ajan:** bilgisayarda `EvimAgent` görevini durdurup başlat (kod değişince).

## Sorun giderme

| Belirti | Olası neden / çözüm |
|---|---|
| "Hey Jarvis" hiç duymuyor | Pil kısıtlaması açık (6. adım); mikrofon izni; bildirimde "dinliyor" yazısı yoksa Ayarlar'dan *Sesle uyandır*'ı kapat-aç; çok sessiz ortamda biraz daha yüksek sesle de dene |
| Yanlış zamanda tetikleniyor | TV/müzik yüksekse; uyandırma cümlesini Ayarlar'dan değiştir |
| Cevap geç geliyor | Hub'ı güncelle; internet/Wi-Fi; NVIDIA yavaşsa 4-5 sn sürebilir, kısa komutlar etkilenmez |
| "Bilgisayar kapalı" diyor ama açık | Ajan çalışmıyor ya da IP değişti: bilgisayarda ajanı yeniden başlat; hub ile aynı ağda mısın? |
| Ses telefonun kadın sesi | Hub'a ulaşılamıyor ya da ses üretilemiyor; Ayarlar → Ses kaynağı; hub'ı güncelle |
| Alarm çalmadı | Pil kısıtlaması; bildirim izni; telefon "Rahatsız etme"deyse alarm kanalına izin ver |
| "Ekranı kapatmak için izin ver" | Ayarlar → Telefon kontrolü → İzin ver |
| "Yapay zekâya ulaşamadım" | NVIDIA kotası/ağ; kısa komutlar yine çalışır; birkaç dakika sonra düzelir |
| Uygulama PIN istiyor | Oturum süresi doldu ya da sunucu adresi değişti; PIN'i yeniden gir |

## Güvenlik

- Tüm API uçları PIN'le açılan oturum anahtarı ister; 5 yanlış PIN 60 saniye kilitler; ajan hem IP hem gizli anahtar ister.
- Yapay zekâ yalnızca beyaz listedeki işlevleri çağırabilir. Bilgisayarı kapatma/yeniden başlatma onay sormaz ama 5 saniye gecikmelidir ("iptal et" durdurur); onayı geri istersen `hub.json` içine `"confirmPower": true` ekle. Arama/mesaj onayı Ayarlar'dan açılır.
- Komutların NVIDIA'ya (ve yedek olarak Gemini'ye) gittiğini, sesin EVREN'de (Türkiye) üretildiğini unutma.
- Anahtarlar `%USERPROFILE%\.evim\` içinde; imza dosyası yedeği `<yedek klasörü>\controller-imza\` (ayrıca USB'ye al).
- EVREN ücretsiz dönemi **1 Aralık 2026**'da bitiyor; sonrasında ses otomatik Edge/Piper'a düşer.

## Testler

Proje klasöründe: `npm test` (güvenlik, ses komutları, uyarılar, misafir/tanı/zamanlama, Java-sunucu eşliği). Gerçek sunucuya/ajana dokunmaz; geçici klasör ve rastgele port kullanır. Kod değiştirince çalıştır.
