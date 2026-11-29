# Jarvis – Anlaşılan Komutlar (kural tabanlı, yapay zekâsız)

Kaynak: `server.js` içindeki `voiceIntent` / `phoneIntent` / `calcIntent` / `talkIntent`. Telefondaki çevrimdışı karşılığı `LocalCommands.java` (yalnızca "Telefon" bölümü + saat/tarih/hesap).
Örnekler kuralın anladığı biçimlerdir; sözcüğün çekimli hali de tutar (ör. "aç", "açar mısın", "açsana"). Konuşma tanıma çıktısı küçük harf, noktalamasız, Türkçe karakterler sadeleştirilmiş (ı→i, ş→s ...) işlenir.

Liste "yapay zekâya gitmeden" çalışanlardır. Burada olmayan cümle yapay zekâya (NVIDIA/Gemini) gider; o da anlamazsa "anlayamadım" der.

## Telefon (hub'a ulaşılamasa da çalışır: ★)
| Konu | Örnek cümleler |
|---|---|
| Alarm ★ | "yarın sabah 7'de alarm kur", "saat 6.30 alarm", "her gün 8'e alarm", "alarmları listele", "alarmı iptal et" |
| Hatırlatıcı ★ | "10 dakika sonra hatırlat çamaşırı", "akşam 8'de ilaç hatırlat", "hatırlat" (saati sorar) |
| Zamanlayıcı ★ | "20 dakika zamanlayıcı kur", "5 dakika sonra uyar", "zamanlayıcı ne kadar kaldı", "zamanlayıcıyı iptal et", "pomodoro" (25 dk) |
| Uyku zamanlayıcı ★ | "30 dakika sonra ekranı kapat", "uyku zamanlayıcı kur", "uyku zamanlayıcıyı iptal et" |
| Kronometre ★ | "kronometre başlat", "kronometre kaç oldu", "kronometreyi durdur" |
| El feneri ★ | "el fenerini aç", "feneri kapat" |
| Ekran ★ | "ekranı kapat", "telefonu kilitle" |
| Ses ★ | "sesi kıs", "sesi yükselt", "sesi yüzde 40 yap", "telefonu sessize al" |
| Rahatsız etme ★ | "rahatsız etme modunu aç/kapat" |
| Pil ★ | "pil kaç", "şarj ne durumda" |
| Telefonu bul ★ | "telefonum nerede", "telefonu bul" (alarm sesiyle çalar) |
| Şarkı adı ★ | "bu şarkı ne", "ne çalıyor", "hangi parça bu" |
| Takvim ★ | "takvimde ne var", "yarın toplantı var mı", "etkinlik ekle yarın 3'te diş" |
| Arama / SMS | "anneyi ara", "ahmete mesaj at geliyorum", "whatsapp ahmet nerdesin" |
| Aramalar | "son aramalar", "kim aradı", "cevapsız aramalar" |
| Bildirimler | "bildirimlerimi oku", "kim yazdı", "cevap ver: geliyorum" |

## Genel (hub gerekir)
| Konu | Örnek cümleler |
|---|---|
| Saat / tarih | "saat kaç", "bugün günlerden ne", "kaçıncı haftadayız", "bayrama kaç gün var", "resmi tatil ne zaman" |
| Hesap | "yirmi beş çarpı dört", "yüzde 15'i 200'ün", "144'ün karekökü", "7'nin karesi" |
| Hava | "hava nasıl", "yarın yağmur var mı", "ankara hava durumu" (şehir: "şehrim ankara") |
| Döviz | "dolar kaç", "50 euro kaç lira eder" |
| Haber | "haberleri oku", "teknoloji haberleri" |
| Özet | "günün özeti", "bugün ne var", "evde durum ne" |
| Liste / not | "listeye süt ekle", "alışveriş listesinde ne var", "listeden sütü çıkar", "listeyi temizle", "not al: pazartesi sınav", "notları oku" |
| Hafıza | "hatırla: kedimin adı pamuk", "hakkımda ne biliyorsun", "unut …", "hafızayı temizle" |
| Otomatik rutin | "her sabah 8'de günaydın de", "zamanlanmış rutinleri listele" |
| Pano | "panoyu özetle", "panoyu çevir", "panoyu oku" |
| Rutinler | "günaydın", "iyi geceler", "çıkıyorum", "eve geldim", "ders çalışıyorum", "oyun oynayacağım" |
| Yardım | "yardım", "neler yapabilirsin", "komutlar" |
| Sohbet | "merhaba", "nasılsın", "sen kimsin", "kim yaptı seni", "sıkıldım", "fıkra anlat", "zar at", "yazı tura", "aferin", "teşekkürler / görüşürüz" (sohbeti bitirir) |

## Bilgisayar (PC açık olmalı; kapalıysa Wake-on-LAN denenir)
| Konu | Örnek cümleler |
|---|---|
| Güç | "bilgisayarı aç", "bilgisayar açık mı", "bilgisayarı kilitle", "bilgisayarı uyut", "yeniden başlat", "bilgisayarı kapat" (onay yok) |
| Uygulama | "chrome'u aç", "spotify'ı kapat", "discord aç" |
| Site | "youtube aç", "youtube'da lofi ara", "google'da hava ara" |
| Müzik | "youtube'da … çal" ; "sonraki şarkı", "önceki", "durdur", "devam" ("bilgisayarda" dersen PC'de) |
| Ekran | "ekran parlaklığı yüzde 50", "parlaklığı azalt", "ekranı kapat/aç", "mavi ışığı aç" |
| Ses | "bilgisayarın sesini kıs", "sesi yarıya indir", "sessize al" |
| Pencere | "pencereyi büyüt/küçült/sola/sağa", "diğer monitöre taşı", "masaüstünü göster", "ekran görüntüsü al" |
| Sistem | "işlemci ne durumda", "ram", "disk boş yer", "bilgisayar ne zamandır açık", "sistem durumu" |
| Sahne | "film modu", "oyun modu", "çalışma modu" ve benzeri tanımlı sahneler |
| Robot süpürge | "süpürgeyi başlat/durdur/şarja gönder", "süpürge nerede", "süpürge pili", "güçlü mod" |
| Xbox | "xbox aç" |
| İptal | "iptal", "vazgeç" |

## Bilinen boşluklar (kural yok; yapay zekâya gider ya da anlaşılmaz)
- İsimle şarkı çalma (telefon): "tarkan çal"
- Wi-Fi / Bluetooth / uçak modu aç-kapat (erişilebilirlik servisi gerekir)
- Yol tarifi, TV (IR köprüsü gelmedi), RGB şerit, tavan paneli
- Yeni kişiye WhatsApp yazma
- Misafir PIN: yalnızca saat, hava, medya, ses, parlaklık, mod, sohbet

## Yeni cümle ekleme akışı
1. Cümleleri `scratchpad/dene.js` ile geçici hub'a ver (canlı hub'a değil).
2. Anlaşılmayanlara `server.js`'te kural ekle; telefon komutuysa `LocalCommands.java`'ya da.
3. `tests/offline.test.js` CASES/NONE listesine ekle; `npm test` (sıralı) çalıştır.

## Şarkı, eşya yeri, fiyat alarmı (APK 1.57)

| Konu | Örnek cümleler |
|---|---|
| Şarkıyı adıyla çal | "tarkan şımarık çal", "bana sezen aksu çalar mısın", "telefonda duman çal", "bilgisayarda mabel matiz çal" (ad yoksa eski medya komutu: "müziği çal") |
| Eşya yeri | "anahtarı çekmeceye koydum" -> sonra "anahtar nerede", "anahtarı nereye koydum"; "anahtarı unut" siler |
| Borsa/altın alarmı | "bimas 400 liraya çıkınca haber ver", "tüpraş 380'in altına düşerse haber ver", "altın 6000 olunca söyle", "borsa alarmlarım", "fiyat alarmlarını sil" |

Proaktif uyarılar (kendiliğinden söyler): sabah bugün yağmur, akşam yarın yağmur (>=%60), telefon pili <=%15 ve şarjda değil, fiyat alarmı tetiklenince, robot ve disk/bellek.
Notlar: çalma önce bilgisayarda YouTube'un ilk sonucunu açar (bilgisayar kapalıysa ya da "telefonda" denirse telefonun müzik uygulamasına aratır). Fiyatlar Yahoo'dan, BIST 15 dk gecikmeli; gram altın uluslararası ons x dolar/TL'den hesaplanır, kuyumcu fiyatından sapabilir. Çevrimdışı (hub'sız) modda bu üçü çalışmaz.
