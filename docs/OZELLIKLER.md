# Jarvis / Controller – Tüm Özellikler (APK 1.30)

Not: "Denendi" işareti yok. Telefonda doğrulanmamış olanlar için `DENENECEKLER.md` listesine bak.

## 1. Mimari
- **Hub (server.js)**: Node, bağımlılıksız. Komutları anlar, yapay zekâya sorar, sesi üretir. Uygulama içindeki "Uygulama güncellemesi" ile `server.js` ve `public/*` güncellenir.
- **PC ajanı (agent/agent.js)**: Bilgisayarda uygulama açar/kapatır, sistem bilgisi ve ekran görüntüsü verir.
- **Android uygulaması (APK)**: WebView arayüz, arka plan dinleyici, telefon kontrolü.

## 2. Sesle uyandırma ve konuşma
- Uyandırma kelimesi: **"Jarvis"** (yalnızca bu). Vosk ile cihazda, internetsiz dinler.
- Yanlış uyanmayı azaltma: tuzak kelimeler, güven puanı, en az 0,3 sn kelime süresi, ortam gürültüsü eşiği.
- Müzik çalarken de uyanma (kısmi sonuç, iki kez doğrulama).
- Komut dinleme: Google konuşma tanıma, Türkçe.
- **Sohbet modu**: tek "Jarvis" sonrası sürekli dinleme. Cihaz komutundan sonra gereksiz yeniden dinleme yok. Takip konuşmasında 4 sn sessizlikte biter, art arda 2 anlaşılmayan komutta biter.
- Konuşma: EVREN "emre" sesi, yedekler Edge, Piper, telefon TTS. "Efendim" üslubu. Saat ve sayılar Türkçe okunur.

## 3. Yapay zekâ
- Sıra: öğrenilmiş cevaplar, hızlı kurallar, NVIDIA/Gemini yapay zekâ, kural yedeği.
- Gemini "kurallar anlamayınca" devreye giren yedek beyin.

## 4. Telefon kontrolü (sesle)
- Ekran, fener, ses seviyesi, rahatsız etme.
- Arama, SMS, arama geçmişi, takvim.
- Alarm ve zamanlayıcı.
- **Müzik**: sonraki/önceki şarkı, başa sar, durdur/başlat. Varsayılan telefon. "Bilgisayar" dersen PC'de çalışır.
- **Bildirim oku / cevap ver**: "bildirimlerimi oku", "kim yazdı", "cevap ver: geliyorum". Bildirim erişimi izni gerekir. WhatsApp vb. yanıt düğmesiyle gider.
- Çevrimdışı mod: internet/hub yokken temel komutlar telefonda çalışır (`LocalCommands`).

## 5. PC kontrolü
- Uygulama aç/kapat, sistem bilgisi, masaüstü ve ekran görüntüsü, müzik komutları.
- Güvenlik süzgeçleri: tehlikeli komutlar engelli. PC kapatma ve arama/SMS onayları bilerek kaldırıldı.

## 6. Güvenlik
- PIN koruması. Misafir kullanıcı için engelli komut listesi.
- Gizli anahtarlar proje/OneDrive dışında tutulur.
- Bildirimler yalnızca bellekte, diske yazılmaz, sunucuya gitmez.
- Telefon eylemleri yalnızca telefondan gelen istekte çalışır.

## 7. Pil
- Arka planda WebView zamanlayıcıları durur, web yoklaması gizliyken durur.
- Hub PC yoklaması: aktifken 3 sn, boştayken 20 sn. Uyarı yoklaması 150 sn.
- Dinleyici enerji eşiği, sessizlikte çözücü sıfırlama.
- İsteğe bağlı gece modu. Tanı ekranında "Dinleyici" istatistiği.

## 8. Arayüz
- Sadeleştirilmiş sekmeler, Ayarlar sekmesi, açılır bölümler.
- İzin düğmeleri (bildirim erişimi dahil) ve Tanı ekranı.

## 9. Henüz yok / planlı
- RGB LED şerit (ürün bilgisi bekleniyor), TV (IR köprüsü), Xbox, tavan paneli.
- WhatsApp'ta yeni kişiye mesaj yazma, isimle şarkı başlatma, yol tarifi.
- APK kendi kendine güncelleme, hub↔telefon HTTPS, proaktif bildirimler, konuşmacı tanıma.
- EVREN ücretsiz dönemi 1 Aralık 2026'da bitiyor.

## 10. Sürüm notları
- 1.28: bildirim okuma/cevaplama.
- 1.29: bildirimsiz yedek sürüm (Play Protect için).
- 1.30: "Jarvis" yanlış uyanma sıkılaştırması, bildirim servisi dahil.
