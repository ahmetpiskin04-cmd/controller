# Denenecekler listesi (APK 1.21)

Bunların hiçbiri telefonda henüz denenmedi; bilgisayarda otomatik testlerden geçti. Sırayla ilerle, bir şey beklediğin gibi olmazsa **maddenin numarasını ve ne gördüğünü** bana yaz. Kurulum adımları için `docs/KURULUM.md`.

## A. Önce bunlar (her şeyin temeli)
1. [ ] **Kurulum:** APK 1.21'i kur, uygulamadan sunucuyu güncelle (Bilgisayar → Uygulama güncellemesi), PIN gir.
2. [ ] **Pil kısıtlamasını kaldır** (Ayarlar → Uygulamalar → Controller → Pil → Kısıtlamasız) ve son uygulamalarda kartı kilitle.
3. [ ] **Dinleyici ölmüyor mu:** "Hey Jarvis" → "saat kaç" → bekle → tekrar "Hey Jarvis" → "sesi kıs". İkincisi de çalışmalı. *(Daha önce ilk cevaptan sonra dinleyici ölüyordu, düzeltildi; en önemli kontrol bu.)*
4. [ ] **Sohbet modu:** bir kez "Hey Jarvis" de, art arda 3 komut ver (seslenmeden). "Sağ ol" deyince kapanmalı.
5. [ ] **Konuşmayı kesme:** uzun bir cevap sırasında "Hey Jarvis" de: susup dinlemeli. Susmazsa ya da kendi kendini kesiyorsa Ayarlar → Konuşmayı kesme'yi kapat ve haber ver.
6. [ ] **Yanlış tetiklenme:** TV/müzik açıkken bir süre bırak; kendiliğinden "Hey Jarvis" sanıyor mu?
7. [ ] **Hız:** "sesi aç", "saat kaç", "film modunu aç" komutlarında cevap hissi hızlı mı? (Hedef: bir saniyenin altında konuşmaya başlaması.)
8. [ ] **Ses:** erkek ses (emre) geliyor mu? "Emredersiniz efendim" anında, devamı hemen arkasından mı?
9. [ ] **Ayarlar sade mi:** her ayar tek satır, izin düğmeleri "İzin ver / Açık". Sunucu güncellenmeden eski yazılı hâli görünür.

## B. İzinler (Ayarlar'dan, tek tek)
10. [ ] **Telefon kontrolü** (cihaz yöneticisi) → "telefonun ekranını kapat". Ekran kilitlendikten sonra parmak iziyle açılıyor mu, yoksa PIN mi istiyor? *(PIN isterse söyle.)*
11. [ ] **Rahatsız etme izni** → "rahatsız etme modunu aç / kapat".
12. [ ] **Takvim izni** (okuma + yazma) → aşağıdaki takvim maddeleri.
13. [ ] **Arama ve mesaj izinleri** (4 izin tek seferde).

## C. Telefon komutları
14. [ ] "El fenerini aç" / "feneri kapat".
15. [ ] "Telefonun sesini yüzde 40 yap", "telefonun sesini kıs", "telefonu sessize al".
16. [ ] "Pil ne durumda" → şarj yüzdesi ve şarj oluyor mu, doğru mu?

## D. Alarm, zamanlayıcı, hatırlatıcı
17. [ ] **10 saniye sonra hatırlat** → 10 saniye sonra bildirim sesi + sesli "Süre doldu efendim". (Telefon kilitliyken de dene.)
18. [ ] **2 dakika sonrasına alarm:** "bu saatten 2 dakika sonrasına alarm kur" (saati söyleyerek). Çalıyor mu, ses ne kadar sürüyor, bildirimi kaydırınca susuyor mu?
19. [ ] **Telefonu yeniden başlat** (alarm kurulu iken): alarm hâlâ çalıyor mu?
20. [ ] **Tekrarlayan:** "her gün sabah 9da ilaç içmemi hatırlat" → Ayarlar → *Alarm ve zamanlayıcılar* listesinde görünüyor mu? Çaldıktan sonra ertesi güne kendiliğinden kuruluyor mu? *(Bunu görmek için alarmı birkaç dakika sonraya kur, çal, listeye tekrar bak.)*
21. [ ] "Alarmlarım neler", "alarmı iptal et", listeden tek tek ✕ ile silme.
22. [ ] "Pomodoro başlat" (25 dk), "zamanlayıcıda ne kadar kaldı".

## E. Takvim
23. [ ] "Bugün takvimimde ne var" / "yarın toplantım var mı" (takvimde etkinlik varken ve yokken).
24. [ ] **Takvime ekleme:** "yarın saat 3e toplantı ekle" → telefonun takviminde yarın **15:00** olarak görünüyor mu? "Yarın sabah 8de doktor randevusu ekle" → 08:00?
25. [ ] **Etkinlikten önce uyarı:** 10-15 dakika sonrasına bir etkinlik koy; "… için N dakika var" bildirimi + sesli haber geliyor mu?

## F. Liste, not, hafıza
26. [ ] "Alışveriş listesine süt ve ekmek ekle", "listemde ne var", "listeden süt çıkar". Ayarlar → *Liste ve notlar*'ta görünüyor mu, oradan ekle/sil çalışıyor mu?
27. [ ] "Not al: yarın toplantı saat üçte", "notlarımı oku".
28. [ ] **Hafıza:** "Hatırla: ben vejetaryenim" → sonra "bugün akşam ne yiyeyim?" (cevapta dikkate alıyor mu?) → "hakkımda ne biliyorsun" → "unut: vejetaryenim".

## G. Arama ve mesaj
29. [ ] "[Rehberdeki biri]'ni ara" → onay sormadan arıyor mu? (Ayarlar'da *Aramadan önce onay sor* kapalı.) Çift SIM varsa doğru hattan mı?
30. [ ] Aynı isimde iki kişi varken "Ahmet'i ara" → "Hangisi?" sorusu, "Yılmaz olan" cevabı.
31. [ ] "Anneme mesaj gönder geç kalacağım" → SMS gidiyor mu (kendi numarana dene)? Metin söylemeden "anneye mesaj gönder" → "ne yazayım?".
32. [ ] "Son aramalarım", "cevapsız aramalarım var mı".
33. [ ] "112'yi ara" / "polisi ara" → **aramamalı**, reddetmeli.

## H. Bilgisayar
34. [ ] Parlaklık/ses/mavi ışık/film modu; yan monitör (Casper) %15'te okunaklı mı?
35. [ ] "Discordu aç", "chrome'u kapat", "hesap makinesini aç".
36. [ ] "Pencereyi sola yasla / büyüt / diğer monitöre taşı".
37. [ ] **Bilgisayarı kapat:** onay sormadan "5 saniye içinde kapanıyor" diyor mu; hemen "iptal et" deyince duruyor mu? *(Dikkat: gerçekten kapanır, işini kaydet.)*
38. [ ] **Pano:** bir metin kopyala → "panodakini oku", "panodakini çevir" (İngilizce metin kopyalayıp), "panodakini özetle".
39. [ ] Disk/sistem: "diskte ne kadar yer var", "işlemci ne kadar kullanılıyor".

## I. Rutinler ve otomasyon
40. [ ] "Günaydın" (önce "şehrimi [şehir] yap" de, hava gelsin), "iyi geceler", "çıkıyorum", "eve geldim", "bugünün özeti".
41. [ ] **Zamanlanmış rutin:** "her sabah 7de günaydın rutinini çalıştır" kur (test için birkaç dakika sonrasına: "her gün 21:45'te iyi geceler"); saati gelince telefon sesli söylüyor mu?
42. [ ] **Hızlı ayar karosu:** bildirim çubuğunu aç → kalem → "Asistan" karosunu ekle → dokun: uyandırma cümlesi beklemeden dinliyor mu?
43. [ ] **Eve gelince otomatik** (açıp dene): evden çık, 20+ dakika dışarıda kal, ev Wi-Fi'ye dön: "eve geldim" kendiliğinden çalışıyor mu? (Varsayılan kapalı.)
44. [ ] **Yağmur uyarısı:** *(şehir kayıtlıyken)* yağışlı bir sabah 07:00-10:00 arası "şemsiye" bildirimi geliyor mu? *(Bu hava şartına bağlı, gelmeyebilir.)*

## J. Dayanıklılık
45. [ ] **Hub kapalıyken** (hub telefonunu kapat): "el fenerini aç", "yarın sabah 7de alarm kur", "anneyi ara" yine çalışıyor mu (çevrimdışı mod)? Bilgisayar komutları "Sunucuya ulaşamadım" demeli.
46. [ ] **Sunucu izleme:** hub kapalı 10 dakika → "Sunucuya ulaşılamıyor" bildirimi; açınca "yeniden ulaşılıyor".
47. [ ] **Disk uyarısı:** (zor tetiklenir) %95 dolu bir sürücü olursa bildirim.
48. [ ] **Misafir PIN:** Ayarlar → Misafir PIN; çıkış yapıp misafir PIN'iyle gir: "saat kaç" çalışsın, "bilgisayarı kapat" / "anneyi ara" / ayarlar **çalışmasın**.
49. [ ] **Tanı ekranı:** Ayarlar → Tanı → Yükle: son komutlar, süreler (ms) mantıklı mı; anahtarlar ve bilgisayar durumu doğru mu?
50. [ ] **Yedek:** hub klasöründe `backups/<tarih>/` oluşuyor mu (ertesi gün).

## K. Bir hafta kullanınca bak
- Yanlış anladığı / yavaş kaldığı cümleleri not al (Tanı ekranında görünür).
- Pil harcaması: Ayarlar → Pil → Controller (hedef: günde %10'un altı).
- Yanlışlıkla çalışan komut oldu mu (özellikle bilgisayar kapatma, arama)? Olduysa onayı geri açarız (`confirmPower`, *Aramadan önce onay sor*).
- 1 Aralık 2026'dan sonra ses (EVREN) değişiyor mu / ücretli mi oluyor?

## L. Pil (APK 1.22 ile eklendi)
- [ ] Kurduktan sonra bir gün kullan, **Ayarlar → Tanı → Yükle**'deki "Dinleyici" satırını bana yaz (dinleme süresi, tanıyıcı çalışma süresi ve yüzdesi, uyandırma sayısı) ve Android'in gösterdiği **günlük pil yüzdesini**. (Önceki sürümde günde %27-34 çıkmıştı; hedef %10 altı.)
- [ ] Tanıyıcı yüzdesi %10'un üstündeyse ortam gürültüsü pili yiyor demektir. İşe yaramazsa Ayarlar'dan *Gece dinlemeyi kapat (01:00-07:00)* aç.

## M. Telefonda müzik (APK 1.23)
- [ ] Spotify/YouTube Music çalarken (telefon): "sonraki şarkı", "önceki şarkı", "müziği durdur", "devam et", "şarkıyı başa sar" telefondaki uygulamayı yönetiyor mu?
- [ ] "bilgisayarda sonraki şarkı" bilgisayardakini yönetiyor mu (telefondakine dokunmadan)?

## N. Son düzeltmeler (APK 1.26)
- [ ] Cihaz komutundan sonra (ses aç, şarkıyı başlat) dinleme kapanıyor, şarkı yeniden durmuyor.
- [ ] Müzik çalarken (normal ve yüksek ses, kulaklık) Hey Jarvis duyuluyor mu?
- [ ] Saat/yüzde/tarih Türkçe okunuyor (on beş elli altı).
- [ ] Emredersiniz efendim sonrası ikinci bir ses Tamam demiyor.
- [ ] Pil: uygulama arka plandayken sayfa yoklaması durdu; bir gün sonra günlük pil yüzdesi ve Tanı Dinleyici satırı.

## O. Bildirim okuma ve cevap (APK 1.28)
- [ ] Ayarlar > Bildirim erişimi (mesaj oku, cevap ver) > İzin ver: açılan listede Controller'ı aç.
- [ ] Birine WhatsApp yazdır, 'bildirimlerimi oku' / 'yeni mesajım var mı' / 'kim yazdı': doğru okuyor mu?
- [ ] 'Cevap ver: tamam geliyorum' > mesaj gerçekten gidiyor mu (WhatsApp'ta kontrol et), cevapta kime gittiğini söylüyor mu?
- [ ] Hub kapalıyken de bildirim okuma çalışıyor mu (çevrimdışı)?
