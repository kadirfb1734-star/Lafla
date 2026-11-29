# Sohbet

Mesajlaşma, fotoğraf/video/GIF/dosya/ses mesajı, görüldü bilgisi, çevrimiçi durumu, emoji,
sesli ve görüntülü arama, ekran paylaşma. Telefon, bilgisayar ve tablette tarayıcıdan çalışır.
Aynı hesapla birden fazla cihazdan girilebilir.

Gereken tek şey **Node.js 18 veya üstü**. Kurulacak paket yok (`public/vendor/` içindeki RNNoise dosyaları hazır gelir, MIT/BSD lisanslı).

## 1) Kendi bilgisayarında dene

```
node server.js
```

- Bilgisayarda: `http://localhost:3000`
- Aynı Wi-Fi'daki telefon: ekranda yazan `http://192.168.x.x:3000` adresi

Tarayıcılar mikrofon, kamera, ekran paylaşma ve bildirimi sadece `https://` sayfalarda (bir de `localhost`'ta)
açar. Telefonda `http://192...` ile mesajlaşma çalışır ama **arama ve bildirim çalışmaz**.

## 2) İnternete koy

Node.js çalıştıran herhangi bir barındırma olur (Render, Railway, Fly.io, kendi sunucun...).
Start Command: `node server.js`. Verdiği `https://...` adresini arkadaşınla paylaş.

### Önemli: ücretsiz planlarda veri silinir

Render gibi yerlerin ücretsiz planında sunucu 15 dakika kullanılmazsa uyur ve **dosyalar silinir**
(hesaplar, mesajlar, yüklenen fotoğraflar, bildirim abonelikleri). Uyuyan sunucu bildirim de gönderemez.
Günlük kullanım ve arka plan bildirimi için:

- Sunucunun **hep açık** olduğu ve **kalıcı disk** bağlanabilen bir plan kullan,
- `DATA_DIR` ortam değişkenini o diskin yoluna ayarla (örn. `DATA_DIR=/data`).
  Veri (`data.json`) ve yüklenen dosyalar (`uploads/`) oraya yazılır.

## Özellikler

- **Mesajlaşma:** ✓ gönderildi, ✓✓ iletildi, mavi ✓✓ görüldü, "yazıyor...", son görülme.
- **Medya:** 📎 ile fotoğraf, video, dosya (en fazla 25 MB). Fotoğraflar otomatik küçültülür.
  Mikrofon simgesine basıp ses mesajı kaydedilir. Fotoğrafa dokununca büyür.
- **GIF:** GIF dosyaları 📎 ile gönderilebilir. Arama kutusuyla GIF bulmak için ücretsiz bir Giphy anahtarı gerekir
  (`GIPHY_API_KEY`, aşağıda).
- **Arama:** Sesli ve görüntülü. Aramada:
  - 🎤 mikrofon sessiz, 📷 kamera aç/kapat (sesli aramayı sonradan görüntülüye çevirir)
  - 🔄 ön/arka kamera, 🔦 flaş (arka kamerası ve flaşı olan telefonlarda)
  - 🔍 yakınlaştırma çubuğu (kamera desteklemiyorsa dijital yakınlaştırma)
  - 🖥️ ekran paylaşma (bilgisayar tarayıcılarında; telefon tarayıcıları desteklemiyor).
    ⚙️'dan kalite seçilir: 720p30'dan **4K 60 fps**'ye kadar. Video için önce donanım (GPU) kodlayıcılı
    codec seçilir (genelde H.264); paylaşırken ekranda gerçek çözünürlük, fps, codec ve GPU/CPU yazar.
    **Ekran sesi** ayrı bir kanalda gider, izleyen kişinin ekranında ses çubuğu çıkar. Karşı tarafın sesi
    ekran sesine karışıp geri gitmez (Chrome/Edge'de "Tüm ekran" ya da "Sekme" seçip "Sistem sesini paylaş"
    kutusunu işaretle; pencere paylaşımında ses olmaz, macOS'ta sadece sekme sesi paylaşılır)
  - ⚙️ ses ayarları: gürültü engelleme (**güçlü mod**: RNNoise yapay zekâ filtresi), yankı engelleme,
    otomatik ses seviyesi, ses yalıtımı (destekleyen cihazlarda), "Konuşma" ve "Ham ses" ön ayarları
  - ⬇️ küçült: arama köşede küçük, sürüklenebilir bir pencereye döner, sohbete mesaj yazabilirsin
- **Arka plan:** Uygulama kapalıyken ya da arka plandayken mesaj ve gelen arama bildirimi.
  İlk girişte soldaki "Arka planda bildirim al" düğmesine bas. iPhone'da önce Safari'de
  Paylaş → "Ana Ekrana Ekle" yapıp uygulamayı oradan aç.
- **Cihazlar:** Telefonda tek sütun, bilgisayarda iki panel. Açık/koyu tema.

## Ayarlar (ortam değişkenleri)

| Değişken | Anlamı |
|---|---|
| `PORT` | Dinlenecek port (varsayılan 3000) |
| `DATA_DIR` | `data.json` ve `uploads/` klasörünün yazılacağı yer |
| `GIPHY_API_KEY` | İsteğe bağlı. GIF arama için developers.giphy.com'dan ücretsiz anahtar |
| `TURN_URL`, `TURN_USER`, `TURN_PASS` | İsteğe bağlı TURN sunucusu. Bazı mobil ağlarda aramanın bağlanması için gerekebilir |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` | İsteğe bağlı. Bildirim anahtarı. Verilmezse sunucu ilk açılışta üretir ve `data.json`'a yazar (ilk açılışta loga da yazdırır) |
| `VAPID_SUBJECT` | İsteğe bağlı. Bildirim servislerine bildirilen iletişim adresi (`mailto:sen@ornek.com`) |

## Bilmen gerekenler

- Şifreler düz metin değil, `scrypt` ile özetlenerek saklanır. Mesajlar ve yüklenen dosyalar sunucuda
  **şifrelenmeden** durur; sunucuyu işleten kişi okuyabilir.
- Şifre sıfırlama yok. Şifreyi unutan yeni hesap açmalı.
- Aramalar tarayıcılar arasında doğrudan (WebRTC) kurulur, ses ve görüntü sunucudan geçmez. Birkaç kişilik
  kullanım için tasarlandı.
- Yüklenen dosyalar silinmez. Disk dolarsa `uploads/` klasörünü elle temizle.
- Tarayıcı sekmesi kapalıyken ses/görüntü araması sürmez; sadece bildirim gelir ve uygulamayı açınca arama
  (45 saniye içinde) çalmaya devam eder.
