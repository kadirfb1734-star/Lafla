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

## Yılbaşı teması

1 Aralık - 10 Ocak arasında kendiliğinden açılır (Ayarlar > Görünüm > Yılbaşı'ndan Açık/Kapalı yapılır):
kar yağışı ve birikme (fareyi ya da parmağı birikmiş karın üstünden geçirince erir), yanıp sönen ışıklar,
sallanan süsler ve Türkiye saatine (UTC+3) göre 1 Ocak 00:00'a geri sayım çubuğu. Hafif performans modunda
kar sayısı ve kare hızı düşer.

Animasyonlar açıkken de hafif çalışacak şekilde ayarlıdır: kar 1x çözünürlükte ve sınırlı kare hızında çizilir
(Ayarlar > Görünüm > Yılbaşı > **Kar akıcılığı**: Akıcı ~30 / Dengeli ~20 / Tasarruf ~12 kare/sn; pencere odakta değilse yarı hız),
ışık dizisi 4 grup halinde tek katmanda yanıp söner, Noel Baba duvar kağıdı duran bir sahne + küçük hareketli katmanlardan oluşur
ve 12 kare/sn'ye oturtulmuş `steps()` ile oynar. Arama açıkken duvar kağıdı animasyonları durur.

## Özellikler

- **Mesajlaşma:** ✓ gönderildi, ✓✓ iletildi, mavi ✓✓ görüldü, "yazıyor...", son görülme.
- **Medya:** 📎 ile fotoğraf, video, dosya (varsayılan en fazla 100 GB, `MAX_UPLOAD_MB` ile değişir). Fotoğraflar otomatik küçültülür.
  Mikrofon simgesine basıp ses mesajı kaydedilir. Fotoğrafa dokununca büyür.
- **Mesaj işlemleri (sohbet uygulamalarındaki gibi):** bilgisayarda mesaja **sağ tıkla**, telefonda **basılı tut**: Yanıtla, İlet, Kopyala, Düzenle,
  Sabitle, Benden sil, Herkesten sil. Telefonda mesajı **sağa kaydırınca** yanıtlama açılır.
  - **Yanıtla:** mesajın alıntısı balonun içinde görünür, alıntıya dokununca asıl mesaja gidilir.
  - **Düzenle:** sadece kendi metin mesajların, süre sınırı yok. Düzenlenen mesajda "düzenlendi" yazar.
  - **Sabitle:** her sohbette en fazla 3 mesaj sabitlenir, iki taraf da sohbetin üstündeki çubukta görür (gruplarda tüm üyeler sabitleyebilir).
- **GIF ve meme:** Yazı kutusunda emoji simgesinin yanındaki **GIF** düğmesi paneli açar. Sekmeler:
  - 🕒 **Son:** en son gönderdiklerin
  - ⭐ **Benim:** kendi GIF/WebP/PNG/JPG dosyaların. **+ GIF ekle** ile yüklenir (en fazla 5 MB, kişi başı 80 tane),
    sağ üstteki ✕ ile silinir. Koleksiyon hesabına bağlıdır, her cihazından görünür; sadece sen görürsün
  - 😀 **Tepki** ve 🗿 **Meme:** hazır gelen 33 animasyonlu GIF (`public/gifpack/`). Üstteki kutudan Türkçe arama yapılır (kalp, çay, maaş...)
  - 🔎 **Ara:** Giphy araması. Sadece ücretsiz bir Giphy anahtarı (`GIPHY_API_KEY`, aşağıda) verirsen görünür
  - 📎 ile GIF dosyası göndermek de çalışmaya devam eder.
  - Yeni hazır GIF eklemek için `tools/gifpack.py` içindeki listeye bir satır ekleyip
    `python3 tools/gifpack.py` çalıştır (Pillow + Noto Color Emoji + Anton yazı tipi gerekir). Ya da `.gif` dosyasını
    `public/gifpack/` içine koyup `manifest.json`'a ekle.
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
  - 🎧 **mikrofon ve hoparlör seçimi:** Ayarlar > Sesler'den ya da aramadaki ⚙️'dan (hoparlör seçimi tarayıcı destekliyorsa; iPhone'da yok)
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
| `MAX_UPLOAD_MB` | İsteğe bağlı. Gönderilebilecek en büyük dosya, MB olarak (varsayılan 102400 = 100 GB) |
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

## Masaüstü uygulaması

`desktop/` klasöründe Windows için Electron uygulaması var (`desktop/README.md`). Aynı sunucuya bağlanır.

## Yenilikler
- Cam efektli yeni tasarım, SVG ikonlar, koyu/açık tema; çevrimiçi noktası, "son görülme", "İletildi/Görüldü"
- Mesaj silme: mesaja sağ tıkla (telefonda basılı tut) → Benden sil / Herkesten sil
- Ayarlar (⚙️): kayıtlı hesaplar ve hesap değiştirme, mesaj/zil sesleri ve ses seviyesi
- Hesaplar bu cihazda hatırlanır. Sunucu sıfırlanırsa kayıtlı bilgiyle hesap otomatik yeniden açılır
  (eski mesajlar kalıcı disk yoksa gider; Render'da kalıcı disk bağla ya da `DATA_DIR`'i kalıcı bir klasöre ayarla)
- Görüntülü arama: yüz efektleri (korkunçtan komiğe) ve filtreler, kamera ve ekran için otomatik kalite
- Uygulamadan çıkınca arama sürer (telefonda kamera kapanır, ses devam eder; destekleyen cihazda resim içinde resim)


## Yeni: Gruplar ve profil fotoğrafı
- Sol üstteki **iki kişi** simgesiyle grup kur (en fazla 30 kişi). Grup adına/üstüne dokununca grup bilgisi açılır: fotoğraf, ad, üye ekle/çıkar (çıkarmayı yönetici yapar), gruptan ayrıl.
- Grup mesajlarında gönderen adı görünür, "Görüldü · 2/3" sayacı vardır, mesaj silme çalışır (yönetici herkesinkini herkesten silebilir). Grup araması için aşağıya bak.
- **Ayarlar → Profil**: fotoğraf seç, sürükleyip yakınlaştır, kaydet; isim değiştir. Fotoğraf herkeste anında güncellenir.
- Sunucuya yeni alanlar eklendi (`groups`, `gmsgs`, `uploads/av_*`). Eski `data.json` aynen çalışır. Render'da veri kalıcı olsun diye Disk + `DATA_DIR` kullanmayı unutma.
- Telefon tarayıcısında ekran paylaşımı: Chrome/Samsung/Firefox Android tarayıcı olarak desteklemiyor, siteyle eklenemez. Destekleyen tarayıcıda düğme otomatik çıkar.

## Yeni: Grup yönetimi
- **Yönetici görünür:** Grup bilgisinin üstünde "Yönetici: ...", üye listesinde "Yönetici" etiketi, üst çubukta adının yanında "(yönetici)", mesajlarda gönderen adının yanında "yönetici" rozeti.
- **Sonradan davet:** Grup bilgisi → "Gruba kişi davet et / ekle" (kullanıcı adıyla) ya da **Davet bağlantısı** (paylaş/kopyala). Bağlantıyı açıp giriş yapan gruba katılır (`/?join=...`). Sadece yönetici bağlantıyı yenileyip eskisini geçersiz kılabilir.
- **Grup araması:** Grup üst çubuğundaki arama simgesi (ya da grup bilgisi → "Grupta mesaj ara"): mesajlarda arar, sonuca dokununca mesaja gider ve vurgular. Sol listedeki arama kutusu artık grup adının yanında üye adlarını da arar.
- **Grubu silme:** Sadece grubu kuran kişi (yönetici) grup bilgisinden "Grubu sil" ile herkes için siler; mesajlar ve dosyalar da silinir. Yönetici gruptan ayrılırsa yöneticilik sıradaki üyeye geçer.

## Yeni: Grup araması
- Grup sohbetinin üstündeki 📞 (sesli) ve 🎥 (görüntülü) düğmeleriyle grup araması başlar. Diğer üyelere gelen arama kutusu çıkar (Katıl / Reddet), uygulama kapalıysa bildirim gider. Arama sürerken sohbetin üstünde "Katıl" şeridi, listede yeşil telefon simgesi görünür. Herkes istediği an katılıp ayrılabilir; son kişi çıkınca arama biter ve sohbete süre yazılır.
- Aramada: 🎤 sustur, 🎧 sağırlaş (hiçbir şey duyma), 📷 kamera aç/kapat (telefonda ön/arka çevirme), 🖥️ ekran paylaşma (ekran sesi dahil, kaliteyi ⚙️'dan seç), ⚙️ gürültü engelleme (yapay zekâ modu dahil), ⬇️ küçült (arama köşede küçük pencereye döner, sohbete bakabilirsin).
- Konuşan kişinin kutusu yeşil çerçeveyle parlar. Ekran paylaşılınca büyük kutuda açılır; istediğin kutuya dokunup sabitleyebilir, ⛶ ile tam ekran yapabilirsin. Kutudaki ayar düğmesinden her kişinin sesini (ve ekran sesini) sadece kendin için kısıp açabilirsin.
- Aramada en fazla 8 kişi olur. Herkes herkese doğrudan bağlandığı için ses/görüntü sunucudan geçmez ama kişi sayısı arttıkça yükleme hızı bölünür; kalite kişi sayısına göre otomatik düşürülür. Ekran paylaşımı bilgisayar tarayıcılarında çalışır. Bazı mobil ağlarda bağlantı için TURN sunucusu gerekebilir (`TURN_URL`).
- Bir kişi uygulamayı kapatır ya da interneti giderse yaklaşık 35 saniye içinde aramadan düşer. Aynı hesapla aynı aramaya iki cihazdan girilemez.

## Yeni: Uyanık tutma botu ve kalıcı yedek

**Arka plan botu (gizli):** Sunucu açılınca kendi dış adresine her 4 dakikada bir `/healthz` isteği atar; ekranda hiçbir şey görünmez.
Render'da `RENDER_EXTERNAL_URL` otomatik gelir, ek ayar gerekmez. Başka yerde `KEEPALIVE_URL=https://adresin.onrender.com` ver.
`KEEPALIVE_MIN` ile süre değişir (varsayılan 4).
Not: sunucu zaten uyuyorsa kendi kendini uyandıramaz. Ek güvence için ücretsiz bir dış izleyici (UptimeRobot) ile
`https://adresin/healthz` adresini 5 dakikada bir kontrol ettir.

**Kalıcı yedek:** Hesaplar, arkadaşlar, mesajlar, gruplar ve oturumlar (`data.json`) değiştikçe en geç 30 saniyede bir
özel (secret) bir GitHub Gist'e yedeklenir. Sunucu sıfırlanıp boş açılırsa oradan otomatik geri yüklenir.
1. GitHub → Settings → Developer settings → Personal access tokens → sadece **gist** izniyle token üret.
2. Ortam değişkeni: `BACKUP_GITHUB_TOKEN=<token>`. İlk açılışta loga `BACKUP_GIST_ID=...` yazılır; onu da ortam değişkeni olarak ekle.
3. Bitti. Bundan sonra sunucu silinse bile giriş, arkadaşlar ve mesajlar geri gelir.

Sınırlar: Yüklenen fotoğraf/video/dosya ve profil fotoğrafları (`uploads/`) yedeğe girmez; onlar için kalıcı disk gerekir.
Mesaj metinleri şifrelenmeden Gist'e gider (Gist gizli ama GitHub hesabını sen yönetiyorsun).

## Yeni: Arkadaşa takma isim
- Bir sohbetin üstündeki isme (ya da fotoğrafa) dokun → "Kişi bilgisi" açılır. "Bu kişiye verdiğin isim" kutusuna istediğini yaz, **Kaydet**.
- İsim sohbet listesinde, sohbet başlığında, grup mesajlarında, aramada ve bildirimlerde görünür; listedeki aramada da bulunur.
- Sadece sende görünür, karşı taraf kendi adını görmeye devam eder. Hesaba bağlı olduğu için tüm cihazlarında aynıdır ve Gist yedeğine dahildir.
- "Gerçek isme dön" ile kaldırılır.

## Yeni: Temalar, saydamlık, renkler, sesler, kamera çevirme
- **Ayarlar → Görünüm:** 8 tema (iOS 27 Cam, Aurora, Gün Batımı, Okyanus, Orman, Lavanta, Şeker, Grafit), Açık/Koyu mod,
  vurgu rengi (hazır renkler + "+" ile kendi rengin), **Saydamlık** ve **Bulanıklık** çubukları. "Görünümü varsayılana döndür" ile sıfırlanır.
  Seçimler tarayıcıda saklanır, her cihazda ayrı ayarlanır.
- **Sesler:** 18 mesaj sesi, 15 arama zil sesi (Ayarlar → Sesler). Dokununca önizlemesi çalar.
- **Kamera çevirme:** Düğme artık dönen oklu kamera simgesi, altında hangi kameranın açık olduğunu gösteren **Ön / Arka** etiketi var; çevirince ekranda "Ön kamera / Arka kamera" yazar.

## Yeni: Ekran paylaşımını izleme kontrolleri ve GPU önceliği
- Biri ekran paylaşınca (birebir aramada) sağ üstte **Tam ekran**, **Küçült**, **İzlemeden ayrıl** düğmeleri çıkar. Videoya çift tıklayınca da tam ekran olur (Esc ile çıkılır).
- **İzlemeden ayrıl:** Görüntü kapanır, ses susar ve paylaşan tarafa haber gider; paylaşan kişinin bilgisayarı sana görüntü kodlayıp göndermeyi durdurur (işlemci/ekran kartı ve internet boşa gitmez). **İzle** ile geri dönersin. Paylaşan kişi "karşı taraf izlemiyor" yazısını görür.
- Grup aramasında paylaşılan ekranın kutusunda da aynı düğmeler vardır (göz simgesi = izlemeden ayrıl, "İzle" = geri dön).
- **GPU öncelikli** (Arama ayarları → paylaşım): Video kodlayıcı seçiminde hem kodlamada hem çözmede ekran kartı desteği olan codec (genelde H.264) öne alınır. Paylaşırken ve izlerken ekranda "GPU" ya da "CPU" yazar; CPU yazıyorsa tarayıcıda "Kullanılabilir olduğunda donanım hızlandırmayı kullan" (Chrome: Ayarlar → Sistem) açık olmalı ve ekran kartı sürücüsü güncel olmalı.
- Sunucuya yeni sinyal türü (`watch`) eklendi: `server.js` de güncellenmeli.

## Telefonda ekran paylaşma (iPhone / Android)
- **iPhone:** iOS 27 ve üstündeki Safari ekran paylaşmayı destekler (iOS 26 ve öncesinde yoktur).
- **Android:** Chrome dahil hiçbir Android tarayıcısı telefondan ekran paylaşmayı (getDisplayMedia) desteklemez; bu uygulamadan bağımsız bir tarayıcı sınırıdır. Android'de başkasının paylaştığı ekranı izlemek ve kamerayı paylaşmak çalışır.
- Ekran paylaş düğmesi artık desteklenmeyen tarayıcılarda gizlenmez; soluk görünür ve dokununca nedenini ve ne yapılacağını söyler.

## Ses ayarları (arama içinde)
- **Mikrofon yükseltme** (100–400%): sesin karşıya az gitmesi durumunda. iPhone'da varsayılan 200%.
- **Karşı tarafın sesi** (0–300%): WebAudio kazancı, iPhone'da da çalışır.
- **Hoparlör / ahize**: iOS 16.4+ `navigator.audioSession` ile.
- **Kulağa dayayınca ekranı karart**: web'de yakınlık sensörü olmadığı için ön kamera ışığıyla algılanır. Ekrana 3 kez hızlı dokunarak geçici açılır.

## Performans ve güncelleme
- **Performans modu** (Ayarlar > Görünüm): Otomatik / Açık / Kapalı. Android ve zayıf cihazlarda otomatik açılır; bulanıklık, hareketli arka plan ve gölgeleri kapatır.
- **Yeni sürüm bildirimi**: `index.html` değişince üstte "Şimdi güncelle / Daha sonra" çıkar. "Daha sonra" o sürüm için tekrar sormaz; görüşme sırasında çıkmaz. "Şimdi güncelle" onaydan sonra "Güncelleme uygulanıyor" ekranıyla uygulamayı yeniden başlatır.

## Yeni: Sunucular (kategoriler ve kanallar)
- **Sunucu kur:** Sol üstteki şeritte (sohbet simgesinin yanında) **+** → "Yeni sunucu kur". Ad, simge (emoji), hazır düzen (Standart: ÖNEMLİ / GENEL / SESLİ kategorileri ve kanalları, ya da Sade) ve istersen başlangıç üyeleri seçilir. Üye eklemeden de kurulur, sonra bağlantıyla davet edersin.
- **Şerit:** Ana liste (sohbet simgesi) ve kurduğun/katıldığın sunucular. Sunucuya dokununca sol panel o sunucunun kanal listesine döner. Okunmamış mesaj sayısı ve @etiket rozeti şeritte görünür.
- **Kanallar:** `#` metin kanalı (mesaj, fotoğraf, dosya, GIF, ses mesajı, yanıtla, sabitle, ara, @etiket hepsi grup sohbetindeki gibi) ve 🔊 sesli kanal. Adın başında emoji verirsen listede `「📜」kurallar` gibi görünür. Kategoriye dokununca açılıp kapanır (okunmamış kanallar kapalıyken de görünür). Kanala basılı tutunca / sağ tıklayınca sessize al.
- **Sesli kanal:** Dokununca doğrudan katılırsın, kimseyi çaldırmaz. Kimlerin sesli kanalda olduğu listede kanalın altında görünür. Aramanın tüm özellikleri (ekran paylaşma, gürültü engelleme, sağırlaş...) grup aramasıyla aynı; en fazla 8 kişi. Sağdaki sohbet simgesi kanalın yazı sohbetini açar.
- **Salt-okunur kanal (🔒):** Kanal ayarında "Sadece yetkililer yazabilsin" açılırsa (duyurular, kurallar gibi) "Kilitli kanallara yaz" yetkisi olmayan üyelerde yazı kutusu yerine bilgi çubuğu çıkar. Sunucu tarafında da engellenir.
- **Yönetim (Kurucu ve yetkili roller, aşağıdaki "Roller ve yetkiler" bölümüne bak):** Sunucu adının yanındaki + ile kanal ekle, ⚙ ile "Sunucu ayarları": ad/simge, **Kanalları ve kategorileri düzenle** (ekle, yeniden adlandır, ok ile sırala, kategori değiştir, sil), üye ekle/çıkar, davet bağlantısı, sunucuyu sil. Kurucu ayrılırsa kuruculuk sunucudaki en yüksek rütbeli üyeye geçer.
- **Davet:** Sunucu ayarları → Davet bağlantısı (`/?sjoin=...`). Bağlantıyı açıp giriş yapan katılır; ya da şeritteki + → "Davet bağlantısıyla katıl" kutusuna yapıştırılır. Yönetici bağlantıyı yenileyip eskisini geçersiz kılabilir.
- **Sınırlar:** Sunucuda en fazla 50 üye, 40 kanal, 15 kategori, 25 rol; kişi başı en fazla 10 sunucu kurma. Sunucudaki herkes tüm kanalları görür (kanala özel yetki yok).
- **Teknik not:** Her kanal arka planda sunucuya bağlı bir grup kaydıdır (`groups[id].server / cat / ctype / ro / icon`), sunucular `data.json` içinde `servers` altında durur ve Gist yedeğine otomatik girer. Eski `data.json` aynen çalışır. Yeni uç noktalar: `/api/server/create|update|delete|invite|join|cat|chan`, yeni canlı olay: `server`.

## Yeni: Sunucuda roller ve yetkiler
- **Kurucu:** Sunucuyu kuran kişi **Kurucu** olur. Tüm yetkilere sahiptir, hiyerarşinin en üstündedir, kimse onu sunucudan çıkaramaz ya da ona rol veremez. **Sunucuyu silmek** ve **kuruculuğu başka birine devretmek** sadece Kurucunun elindedir (Sunucu ayarları → üyenin yanındaki simge → "Kuruculuğu bu kişiye devret").
- **Hazır roller:** Yeni sunucuda **Yönetici** (kırmızı, tüm yetkiler) ve **Moderatör** (yeşil: üye çıkar, mesaj yönet, kilitli kanallara yaz, üye ekle) hazır gelir. "Sade" düzende sadece Yönetici vardır. İstediğin kadar özel rol (en fazla 25) oluşturabilirsin.
- **Rol oluşturma:** Sunucu ayarları → **Roller ve yetkiler** → **Rol oluştur**. Ad, renk (hazır renkler ya da kendi renk seçicin), "Üye listesinde ayrı göster" ve yetkiler seçilir. Sıra okla değiştirilir; liste yukarıdan aşağıya yetki sırasıdır.
- **Rol verme:** Sunucu ayarları → Üyeler → kişinin yanındaki 👥 simgesi → rolleri aç/kapat. Üyeler rollerine göre gruplanır, rol rengi adın rengi olur ve sunucu kanallarındaki mesajlarda göndericinin yanında rol (ya da "kurucu") rozeti çıkar.
- **Yetkiler:**
  | Yetki | Ne yapar |
  |---|---|
  | Yönetici | Tüm yetkileri verir (sunucuyu silme ve kuruculuğu devretme hariç) |
  | Sunucuyu yönet | Ad / simge değiştirir, davet bağlantısını yeniler |
  | Rolleri yönet | Rol oluşturur, düzenler, sıralar ve üyelere verir |
  | Kanalları yönet | Kanal ve kategori ekler, düzenler, siler, sıralar; kanalda süreli mesajı ayarlar |
  | Üyeleri çıkar | Sunucudan üye çıkarır |
  | Üye ekle | Kullanıcı adıyla kişi ekler (varsayılan olarak @everyone'da açık) |
  | Mesajları yönet | Başkalarının mesajlarını herkesten siler |
  | Kilitli kanallara yaz | Salt-okunur (🔒) kanallara yazar |
- **Hiyerarşi kuralları (sunucu tarafında zorlanır):** Kimse kendi en yüksek rolünden yüksek ya da **eşit** bir rolü düzenleyemez, silemez, yukarı taşıyamaz ya da başkasına veremez; kendi rütbesinden yüksek ya da eşit birini sunucudan çıkaramaz, rolünü değiştiremez. Sahip olmadığın bir yetkiyi bir role ekleyemez ya da çıkaramazsın. Yeni roller listenin en altına eklenir.
- **@everyone:** Roller ve yetkiler → "@everyone" ile herkesin varsayılan yetkileri düzenlenir (Yönetici yetkisi herkese verilemez).
- **Eski sunucular:** Rol alanı olmayan sunucular aynen çalışır; kurucuları otomatik Kurucu olur, roller sonradan eklenir. Şimdiye kadarki "yönetici" artık Kurucudur.
- **Teknik not:** Sunucu kaydına `roles` (yukarıdan aşağıya sıralı: `id, name, color, perms[], hoist`), `mr` (kullanıcı → rol kimlikleri) ve `ev` (@everyone yetkileri) alanları eklendi, Gist yedeğine otomatik girer. Yeni uç nokta: `/api/server/role` (`add | edit | delete | move | assign | everyone`); `/api/server/update`'e `transfer` eklendi. Kural kontrolleri `server.js` içinde `can()`, `roleRank()` ve `chanCan()` işlevlerindedir; istemcide `index.html` içindeki `srvCan()` ile aynı mantık kullanılır. Normal gruplarda (sunucu dışı) eskisi gibi tek yönetici vardır.

## Yeni: Sunucu kanalı düzeni, bildirimler ve tam ekran izleme
- **Üye listesi (sağ panel):** Sunucu kanalındayken sağda üyeler görünür. Önce Kurucu, sonra "üye listesinde ayrı göster" işaretli roller, sonra Çevrim içi ve en altta soluk renkte Çevrim dışı. Ad rolün renginde, yanında rol rozeti ve durum yazısı çıkar. Başlıktaki üye simgesi paneli gizler / gösterir (seçim hatırlanır, telefonda yandan açılır). Üyeye dokununca kartı açılır: mesaj gönder, rolleri düzenle, sunucudan çıkar (yetkine göre).
- **Rol rengi:** Sunucu ayarları → Roller ve yetkiler → rol → **Renk** (hazır renkler ya da kendi seçtiğin). Renk üye listesinde, mesaj gönderen adında ve rozette görünür.
- **Bildirim ayarları (🔔):** Her sohbette başlıktaki zil: *sohbeti sustur* (15 dk, 1 / 3 / 8 / 24 saat ya da ben açana kadar), *Bütün mesajlar*, *Sadece @bahsetmeler*, *Hiçbir şey* (etiketlenince de haber vermez). Süreli sessizlik dolunca kendiliğinden açılır.
- **Sabitlenmiş mesajlar (📌):** Başlıktaki simge sohbetteki sabit mesajları listeler, dokununca mesaja gider, istersen kaldırırsın. Sunucu kanallarında üstteki sabit çubuğu yerine bu düğme kullanılır.
- **Sunucuda ara:** Başlıktaki arama kutusu sunucunun tüm kanallarında mesaj arar, sonuca dokununca o kanala gidip mesajı gösterir.
- **Tam ekran izleme (grup / sunucu araması):** Ekran paylaşımını tam ekran açınca kontroller birkaç saniye sonra kendiliğinden gizlenir; dokununca / fareyi oynatınca ya da alttaki **yukarı ok** ile geri gelir. Alt çubukta **Tam ekran / Tam ekrandan çık** ve **İzlemeden ayrıl** düğmeleri vardır; çubuktaki aşağı ok tam ekranda kontrolleri gizler. 1:1 aramada da gizlenen kontroller için yukarı ok eklendi.
- **Teknik not:** Yeni uç noktalar `/api/notif`, `/api/server/presence`, `/api/server/search`; kayıtta `nlv` (kullanıcı → sohbet → bildirim seviyesi) alanı eklendi, Gist yedeğine otomatik girer. Eski "sessize al" ayarları "Sadece @bahsetmeler" olarak çalışmaya devam eder.

## Yeni: Sesteyken kullanıcı paneli
- Bir sesli kanala ya da grup aramasına girince sol altta panel çıkar: **Ses bağlantısı kuruldu** (kanal / sunucu, kişi sayısı, süre), **aramayı aç**, **aramadan ayrıl**; altında profilin ve adın, **mikrofon** (aç/kapat) ile yanındaki ok (mikrofon seçimi, Arama ayarları), **kulaklık** (sağırlaştır) ile oku (hoparlör seçimi) ve **ayarlar** düğmesi.
- Konuştuğunda profil fotoğrafının çevresi **yeşil yanar** (mikrofon kapalıyken yanmaz).
- Bilgisayarda panel, ekranın köşesindeki küçük arama penceresinin yerine geçer; telefonda eski küçük pencere kullanılır.

## Durum
Ayarlar > Durumum: Çevrimiçi / Rahatsız etme / Çevrimdışı görün + serbest metin (örn. "zirve"). Karşı taraf sohbet başlığında ve avatar noktasında görür (rahatsız etme = kırmızı nokta). Rahatsız etmede mesaj sesi ve push bildirimi susar. Sunucu tarafı: `POST /api/status`.

## Sürüm kontrolü
Sunucu `index.html`'e `<meta name="build">` ekler ve `/api/version` ile güncel sürümü söyler. Sunucu yeniden başladığında canlı bağlantı (SSE) `hello` ile sürümü gönderir, açık sayfalar hemen "Yeni sürüm hazır" bildirimi gösterir. Bunun için `server.js` de güncellenmeli.

## Yedek
Gist yedeği artık profil ve grup fotoğraflarını da içerir (`sohbet-avatars.json`). Sunucu boş diskle açılınca hesaplarla birlikte fotoğraflar da geri yüklenir. Mesajlarla gönderilen medya dosyaları yedeğe dahil değildir.

## Yeni: Arayüzler, duvar kağıtları, koyu tema, hafif çalışma
- **Arayüz düzenleri (Ayarlar → Görünüm → Arayüz):** Cam, Klasik (düz, tam ekran), Sade (çizgili), Kompakt (sıkışık liste), Yumuşak (çok yuvarlak) ve Terminal (köşeli, eş aralıklı yazı). Renk temasından bağımsızdır; istediğin renk temasıyla birleştirilir. Klasik, Sade, Kompakt, Yumuşak ve Terminal bulanıklık ve saydamlık hesabı kullanmaz.
- **4 yeni renk teması:** Kiraz, Nane, Kehribar, Kağıt (toplam 12).
- **Duvar kağıtları:** 8 yerine 20 hazır görsel (şehir gecesi, karlı dağlar, sakura, uzay, dalgalar, geometrik, plaj, synthwave, sonbahar, kamp ateşi, mor sis, yıldızlı gece...) ve görsel dosyası olmayan 8 gradyan. Hazır görseller artık küçük WebP dosyaları (4-36 KB), eskiden bulanıklık filtreli SVG'lerdi; tarayıcı çözerken işlemci harcamıyor. Kendi görselin 1600 px'e küçültülerek saklanır.
- **Koyu tema:** açık temayla aynı kontrast dengesi. Giden baloncuk, gelen baloncuk, ayırıcı çizgiler, yazı ve ikincil yazı renkleri yeniden ayarlandı; duvar kağıdı koyuda otomatik biraz daha karartılır; giriş kutuları ve kaydırma çubukları tarayıcıya koyu olarak bildirilir.
- **Cam efekti (iOS 27 görünümü) varsayılan:** daha saydam (%50) ve bulanık. Android ve zayıf cihazlarda Otomatik mod hafife geçer; Ayarlar → Performans modu'ndan "Hafif" (bulanıklık, animasyon, gölge yok) ya da "Tam efekt" seçilir. Sekme arka plandayken duvar kağıdı ve arka plan çizimi durur.
- **Sunucu:** statik dosyalar bellekte tutulur, metin dosyaları (index.html, js, json) bir kez gzip'lenir (index.html 351 KB → yaklaşık 100 KB), duvar kağıtları ve vendor dosyaları tarayıcıda 7 gün önbelleğe alınır. Yeni sürüm kontrolü 45 sn yerine 3 dakikada bir.
- **Kalıcı duvar kağıtları:** `public/sw.js` hazır duvar kağıtlarını (`/bg/`) ilk indirmede cihazın kalıcı önbelleğine alır; süre sınırı yok, çevrimdışı da açılır. Görselleri değiştirirsen `BG_CACHE` sürümünü artır.
- **Gündüz/gece duvar kağıtları:** 20 hazır duvar kağıdının ve 8 gradyanın hepsinin iki sürümü var. Açık temada gündüz (`ad.webp`), koyu temada gece (`ad-k.webp`) görünür; tema düğmesine basınca anında değişir. Gece sürümlerde gökyüzü karanlık, yıldızlı; gündüz sürümlerde güneşli ve aydınlık. 40 dosya toplam yaklaşık 400 KB. Önbellek sürümü `sohbet-bg-v2`.

## Etiketleme (@)
- Grup sohbetinde yazı kutusuna `@` yazınca üyeler listelenir (ok tuşları + Enter/Tab ya da dokunarak seç, Esc kapatır). `@everyone` (ya da `@herkes`) grubun tamamını etiketler.
- Etiketler mesajda vurgulanır; seni ya da herkesi etiketleyen mesaj sarı çerçeveli görünür. Bir kişiye dokununca onunla sohbet açılır.
- Etiketlenince sohbet sessizde olsa bile ses/bildirim gelir (Rahatsız etme açıksa gelmez). Listede okunmamış sayının yanında turuncu **@** rozeti çıkar.
- Uygulama kapalıyken gelen push bildirimi de etiketlenene sessiz grupta bile gönderilir (sunucu tarafı: `server.js`, `mentionSet`).

## Ekran kartı tasarrufu
Varsayılan olarak açıktır: duvar kağıdı ve süsler hareketsiz, kar ve cam bulanıklığı kapalı. Ayarlar > Görünüm'den kapatılabilir.

## Güvenlik ve dosyalar

Ortam değişkenleri: `MAX_UPLOAD_MB` (varsayılan 500), `INVITE_CODE` (boşsa kayıt herkese açık).

## Destek e-postası

Sunucuya `RESEND_API_KEY` (resend.com anahtarı) ve `SUPPORT_EMAIL` (mesajların geleceği adres, Resend hesabınla aynı) ekle.
