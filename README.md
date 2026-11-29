# Controller (Jarvis)

Türkçe konuşan, evdeki cihazları sesle yöneten kişisel asistan. "Jarvis" deyince telefon dinler, komut hub'a gider, hub komutu anlar ve ilgili cihaza iletir.

<p>
  <img src="docs/screenshots/dark-pc.png" width="240" alt="Bilgisayar sekmesi">
  <img src="docs/screenshots/dark-robot.png" width="240" alt="Robot sekmesi">
</p>

## Neler yapabiliyor

- **Sesle uyandırma:** "Jarvis" kelimesi telefonda, internetsiz (Vosk) algılanır. Sohbet modunda tek uyandırmayla sürekli dinler.
- **Komutlar:** Önce hızlı kurallar, anlamazsa yapay zekâ (Gemini / NVIDIA) devreye girer. Komut listesi: [docs/KOMUTLAR.md](docs/KOMUTLAR.md).
- **Telefon kontrolü:** alarm, zamanlayıcı, hatırlatıcı, fener, ses, arama, SMS, takvim, bildirim okuma.
- **Bilgisayar kontrolü:** uygulama aç/kapat, ses, parlaklık, mavi ışık, pencere, ekran görüntüsü, sistem bilgisi.
- **Akıllı ev:** Xiaomi/Dreame robot süpürge (yerel miio protokolü), Xbox One açma/kapama ve oyun başlatma (Xbox Live bulut komutu), HDMI-CEC ile TV.
- **Bilgi:** hava, haber, döviz, borsa ve altın fiyatı, fiyat alarmı, alışveriş listesi, notlar.

Tüm özellik listesi: [docs/OZELLIKLER.md](docs/OZELLIKLER.md).

## Mimari

```
Telefon (Android uygulaması, dinleyici)
        │  ses → metin (Google tanıma)
        ▼
Hub  (server.js, yedek bir telefonda Termux + Node, bağımlılıksız)
        │  komutu anlar, cihazlara dağıtır
        ├──► PC ajanı (agent/agent.js, Windows, port 3100)
        ├──► Robot süpürge (UDP miio)
        └──► Xbox (Xbox Live bulut)
```

| Klasör | İçerik |
|---|---|
| `server.js`, `public/` | Hub ve web arayüzü (PWA) |
| `agent/` | Windows PC ajanı ve masaüstü parlaklık paneli (C#, `agent/desktop/build.ps1` ile derlenir) |
| `android/` | Android uygulaması kaynağı (Java, WebView + arka plan dinleyici) |
| `tests/` | Testler (`npm test`) |
| `docs/` | Kurulum, komutlar, özellikler |

## Kurulum

Ayrıntılı adımlar: [docs/KURULUM.md](docs/KURULUM.md).

- **Hub:** Node.js yeterli (güncel bir sürüm), ek paket yok. `node server.js` (ilk açılışta rastgele bir PIN üretir ve `~/.evim/hub.json` içine yazar).
- **PC ajanı:** Windows'ta `node agent/agent.js`, ayarlar `~/.evim/agent.json`.
- **Android uygulaması:** `android/` klasörü Gradle ile derlenir. Küçük Türkçe Vosk modelini ([alphacephei.com/vosk/models](https://alphacephei.com/vosk/models)) `android/app/src/main/assets/vosk-model/` içine koymalısın (repoda yok, boyutu yüzünden). İmza ayarları `~/.evim/android-signing.properties` dosyasından okunur.
- **Testler:** `npm test`

## Gizli bilgiler ve güvenlik

- Anahtarlar (Gemini, NVIDIA, robot, Xbox oturumu), PIN ve APK imza anahtarı **projede değil**, kullanıcı klasöründeki `~/.evim/` altında tutulur. Bu repoda hiçbiri yoktur.
- Hub PIN ile korunur, PC ajanı yalnızca izinli IP adreslerinden ve ortak gizli anahtarla komut alır.
- Hub ile PC ajanı arasındaki yapılandırma aktarımı AES-256-GCM ile şifrelidir.
- Kendi cihazlarında kullanmak için tasarlanmıştır. Hub'ı doğrudan internete açma, Tailscale gibi bir özel ağ kullan.

## Dürüst notlar

- Bu kişisel bir projedir. Çoğu özellik tek bir ev kurulumunda (Samsung telefon, Windows PC, Xiaomi/Dreame robot, Xbox One S) denenmiştir. Başka cihazlarda farklı davranabilir.
- Xbox bulut komutları resmî olmayan, tersine mühendislikle bilinen uç noktalara dayanır, önceden haber verilmeden değişebilir.
- Android uygulamasının bazı sürümleri cihazda denenmemiştir, bkz. [docs/DENENECEKLER.md](docs/DENENECEKLER.md).

## Lisans

MIT, bkz. [LICENSE](LICENSE).
