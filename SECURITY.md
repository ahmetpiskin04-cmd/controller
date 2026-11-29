# Güvenlik

## Güvenlik açığı bildirimi

Bir güvenlik açığı bulursan lütfen **herkese açık issue açma**. Bunun yerine bu deponun
**Security** sekmesinden "Report a vulnerability" ile özel olarak bildir.

## Gizli bilgiler

Bu depoda anahtar, PIN, jeton ya da imza dosyası yoktur ve olmamalıdır. Kendi kurulumunda
bunlar kullanıcı klasöründeki `~/.evim/` altında tutulur (bkz. `docs/KURULUM.md`).
Yanlışlıkla bir anahtar gönderdiysen **önce anahtarı iptal et**, sonra geçmişten sil.

## Kullanım uyarısı

Hub ve PC ajanı kendi ev ağında kullanmak için tasarlanmıştır. Hub'ı doğrudan internete
açma; erişim için Tailscale gibi özel bir ağ kullan. PC ajanı yalnızca izinli IP adreslerinden
ve ortak gizli anahtarla komut kabul eder.
