#!/usr/bin/env python3
"""
Sohbet için hazır GIF paketini üretir (Tepki + Meme).
Kullanım:   python3 tools/gifpack.py
Çıktı:      public/gifpack/*.gif ve public/gifpack/manifest.json

Gerekenler: Pillow, Noto Color Emoji ve Anton yazı tipi.
Yeni GIF eklemek için aşağıdaki REACT veya MEME listesine bir satır ekle.
"""
import json, math, os, random, sys
from PIL import Image, ImageDraw, ImageFont

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, '..', 'public', 'gifpack')
os.makedirs(OUT, exist_ok=True)

EMOJI_FONT = next((p for p in [
    '/usr/share/fonts/truetype/noto/NotoColorEmoji.ttf',
    '/usr/share/fonts/noto/NotoColorEmoji.ttf',
    'C:/Windows/Fonts/seguiemj.ttf'] if os.path.exists(p)), None)
TEXT_FONT = next((p for p in [
    '/usr/share/fonts/truetype/google-fonts/ofl/anton/Anton-Regular.ttf',
    '/usr/share/fonts/truetype/google-fonts/ofl/archivoblack/ArchivoBlack-Regular.ttf',
    'C:/Windows/Fonts/impact.ttf'] if os.path.exists(p)), None)
if not EMOJI_FONT or not TEXT_FONT:
    sys.exit('Noto Color Emoji ve Anton (veya Impact) yazı tipi bulunamadı.')

W = 240          # GIF kenarı (kare)
N = 16           # kare sayısı
DUR = 70         # ms / kare
_emo_cache = {}


def emoji(ch):
    if ch in _emo_cache:
        return _emo_cache[ch]
    f = ImageFont.truetype(EMOJI_FONT, 109)
    im = Image.new('RGBA', (160, 160), (0, 0, 0, 0))
    ImageDraw.Draw(im).text((10, 10), ch, font=f, embedded_color=True)
    im = im.crop(im.getbbox())
    _emo_cache[ch] = im
    return im


def lerp(a, b, t):
    return tuple(int(a[i] + (b[i] - a[i]) * t) for i in range(3))


def canvas(top, bottom=None):
    bottom = bottom or top
    im = Image.new('RGBA', (W, W))
    d = ImageDraw.Draw(im)
    for y in range(W):
        d.line([(0, y), (W, y)], fill=lerp(top, bottom, y / (W - 1)) + (255,))
    return im


def put(im, ch, cx, cy, size, rot=0, sx=1.0, sy=1.0, alpha=1.0):
    e = emoji(ch)
    s = size / max(e.size)
    e = e.resize((max(1, int(e.width * s * sx)), max(1, int(e.height * s * sy))), Image.LANCZOS)
    if rot:
        e = e.rotate(rot, resample=Image.BICUBIC, expand=True)
    if alpha < 1:
        a = e.getchannel('A').point(lambda v: int(v * alpha))
        e.putalpha(a)
    im.alpha_composite(e, (int(cx - e.width / 2), int(cy - e.height / 2)))


def fit_font(text, maxw, start):
    size = start
    while size > 10:
        f = ImageFont.truetype(TEXT_FONT, size)
        if f.getlength(text) <= maxw:
            return f
        size -= 2
    return ImageFont.truetype(TEXT_FONT, 10)


def caption(im, text, where='bottom', size=34, color=(255, 255, 255), cy=None):
    d = ImageDraw.Draw(im)
    f = fit_font(text, W - 16, size)
    if cy is None:
        cy = W - 8 - f.size * 0.55 if where == 'bottom' else 8 + f.size * 0.55
    sw = max(2, f.size // 9)
    d.text((W / 2, cy), text, font=f, fill=color, anchor='mm', stroke_width=sw, stroke_fill=(0, 0, 0))


def save(name, frames):
    path = os.path.join(OUT, name + '.gif')
    pal = [f.convert('RGB').quantize(colors=96, method=Image.Quantize.MEDIANCUT, dither=Image.Dither.NONE) for f in frames]
    pal[0].save(path, save_all=True, append_images=pal[1:], duration=DUR, loop=0, optimize=True, disposal=1)
    return os.path.getsize(path)


def S(t, k=1, ph=0):
    return math.sin(2 * math.pi * (t * k + ph))


def hearts(im, t, ch='❤️', n=5, seed=1, size=34):
    r = random.Random(seed)
    for i in range(n):
        x0 = r.randint(30, W - 30)
        ph = r.random()
        p = (t + ph) % 1
        put(im, ch, x0 + 14 * math.sin(p * 6.28 + i), W - 50 - p * (W - 60), size * (0.6 + 0.6 * (1 - p)), alpha=min(1, 2 * (1 - p)))


# ------------------------------------------------------------- TEPKİ GIF'leri
def r_kalp(t):
    im = canvas((255, 120, 160), (200, 40, 110))
    k = 1 + 0.22 * max(0, S(t, 2)) ** 2
    put(im, '❤️', W / 2, 105, 125 * k)
    caption(im, 'SENİ SEVİYORUM')
    return im


def r_kahkaha(t):
    im = canvas((255, 225, 90), (255, 160, 40))
    put(im, '😂', W / 2, 108, 125, rot=14 * S(t, 2), cy=None) if False else put(im, '😂', W / 2 + 4 * S(t, 4), 108 + 6 * abs(S(t, 2)), 125, rot=14 * S(t, 2))
    caption(im, 'ÇOK GÜLDÜM')
    return im


def r_alkis(t):
    im = canvas((90, 170, 255), (40, 80, 200))
    k = 1 + 0.18 * abs(S(t, 3))
    put(im, '👏', W / 2, 108, 115 * k, rot=6 * S(t, 3))
    caption(im, 'ALKIŞ!')
    return im


def r_ates(t):
    im = canvas((60, 20, 90), (20, 5, 40))
    put(im, '🔥', W / 2, 108, 130, sx=1 + 0.08 * S(t, 3), sy=1 + 0.14 * S(t, 2, .3), rot=5 * S(t, 3))
    caption(im, 'ATEŞ!')
    return im


def r_saskin(t):
    im = canvas((20, 90, 110), (10, 40, 70))
    k = 1 + 0.12 * abs(S(t, 2))
    put(im, '😱', W / 2 + 5 * S(t, 6), 108, 125 * k)
    caption(im, 'NEEE?!')
    return im


def r_aglama(t):
    im = canvas((120, 170, 240), (60, 90, 170))
    put(im, '😭', W / 2, 105 + 4 * S(t, 2), 120)
    for i, x in enumerate((80, 160)):
        p = (t * 2 + i * .5) % 1
        put(im, '💧', x, 120 + p * 70, 26, alpha=1 - p)
    caption(im, 'ÇOK ÜZGÜNÜM')
    return im


def r_asik(t):
    im = canvas((255, 150, 190), (220, 60, 130))
    put(im, '😍', W / 2, 108, 118 + 8 * S(t, 2))
    hearts(im, t)
    caption(im, 'AŞKIM')
    return im


def r_havali(t):
    im = canvas((255, 170, 70), (230, 90, 40))
    put(im, '😎', W / 2, 108 + 5 * S(t, 2), 122)
    for x, y, ph in ((45, 50, 0), (195, 60, .3), (190, 150, .6), (50, 140, .85)):
        k = max(0, S(t, 2, ph))
        put(im, '✨', x, y, 20 + 26 * k, alpha=.3 + .7 * k)
    caption(im, 'HAVALI')
    return im


def r_dusun(t):
    im = canvas((150, 170, 200), (80, 100, 140))
    put(im, '🤔', W / 2, 108, 122, rot=15 * S(t, 1))
    caption(im, 'HMM...')
    return im


def r_super(t):
    im = canvas((110, 220, 130), (30, 150, 80))
    put(im, '👍', W / 2, 112 - 14 * abs(S(t, 2)), 120, rot=-8)
    caption(im, 'SÜPER!')
    return im


def r_selam(t):
    im = canvas((130, 210, 255), (60, 140, 230))
    put(im, '👋', W / 2, 108, 120, rot=28 * S(t, 2))
    caption(im, 'MERHABA!')
    return im


def r_parti(t):
    im = canvas((130, 70, 200), (70, 30, 140))
    put(im, '🎉', W / 2, 105, 110, rot=8 * S(t, 2), sx=1 + .05 * S(t, 4))
    d = ImageDraw.Draw(im)
    r = random.Random(7)
    cols = [(255, 90, 90), (255, 220, 70), (90, 220, 120), (90, 190, 255), (255, 130, 220)]
    for i in range(28):
        x = r.randint(8, W - 8)
        p = (t + r.random()) % 1
        y = -10 + p * (W + 10)
        x += 8 * math.sin(p * 9 + i)
        d.rectangle([x, y, x + 6, y + 9], fill=cols[i % 5])
    caption(im, 'KUTLAMA!')
    return im


def r_uyku(t):
    im = canvas((30, 40, 100), (10, 15, 50))
    put(im, '😴', W / 2 - 15, 118 + 4 * S(t, 1), 115)
    for i in range(3):
        p = (t + i / 3) % 1
        put(im, '💤', W / 2 + 50 + p * 25, 90 - p * 55, 20 + 18 * p, alpha=1 - p * .7)
    caption(im, 'İYİ GECELER')
    return im


def r_kizgin(t):
    flash = .5 + .5 * S(t, 3)
    im = canvas(lerp((200, 30, 30), (255, 90, 60), flash), (90, 10, 10))
    put(im, '😡', W / 2 + 7 * S(t, 8), 108 + 3 * S(t, 7), 122 + 6 * flash)
    caption(im, 'ÇOK KIZDIM')
    return im


def r_tesekkur(t):
    im = canvas((255, 215, 110), (230, 150, 40))
    put(im, '🙏', W / 2, 108, 112 * (1 + .08 * S(t, 2)))
    caption(im, 'TEŞEKKÜRLER', size=34)
    return im


def r_opucuk(t):
    im = canvas((255, 175, 200), (230, 90, 140))
    put(im, '😘', W / 2 - 10, 108, 118 + 6 * S(t, 2), rot=-6 * S(t, 2))
    for i in range(4):
        p = (t * 1.0 + i / 4) % 1
        put(im, '💋' if i % 2 else '❤️', W / 2 + 40 + p * 45, 100 - p * 45 + 10 * i, 18 + 16 * (1 - p), alpha=1 - p)
    caption(im, 'ÖPÜCÜK')
    return im


def r_gunaydin(t):
    im = canvas((255, 235, 140), (255, 175, 70))
    put(im, '☀️', W / 2, 108, 120, rot=360 * t * 0.5 if False else 10 * S(t, 1), sx=1 + .06 * S(t, 2), sy=1 + .06 * S(t, 2))
    caption(im, 'GÜNAYDIN')
    return im


def r_tamam(t):
    im = canvas((120, 220, 200), (30, 140, 140))
    put(im, '👌', W / 2, 112 - 12 * abs(S(t, 2)), 120, rot=10 * S(t, 2))
    caption(im, 'TAMAM')
    return im


# ------------------------------------------------------------------- MEME'ler
def meme_frame(top, bottom, top_color=(255, 255, 255)):
    def deco(im):
        if top:
            caption(im, top, 'top', 34, top_color)
        if bottom:
            caption(im, bottom, 'bottom', 34)
    return deco


def m_yangin(t):
    im = canvas((255, 150, 60), (120, 20, 10))
    for i in range(6):
        x = 20 + i * 40
        put(im, '🔥', x, 190 - 4 * abs(S(t, 2, i * .17)), 55 + 12 * S(t, 3, i * .21), sy=1 + .2 * S(t, 2, i * .3))
    put(im, '🐶', W / 2, 125, 95, rot=2 * S(t, 1))
    put(im, '☕', W / 2 + 52, 150, 38)
    caption(im, 'HER ŞEY YOLUNDA', 'top')
    caption(im, 'BEN İYİYİM')
    return im


def m_drake(t):
    im = canvas((250, 235, 120), (250, 235, 120))
    d = ImageDraw.Draw(im)
    d.rectangle([0, W // 2, W, W], fill=(255, 255, 255, 255))
    d.line([(0, W // 2), (W, W // 2)], fill=(30, 30, 30), width=3)
    put(im, '😖', 48, 62 + 3 * S(t, 2), 68, rot=6 * S(t, 2))
    put(im, '😏', 48, 178 + 3 * S(t, 2, .5), 68, rot=-6 * S(t, 2))
    f = ImageFont.truetype(TEXT_FONT, 21)
    d.multiline_text((156, 60), 'ERKEN\nYATMAK', font=f, fill=(20, 20, 20), anchor='mm', align='center', spacing=2)
    d.multiline_text((156, 180), 'SABAHA KADAR\nTELEFONDA OLMAK', font=f, fill=(20, 20, 20), anchor='mm', align='center', spacing=2)
    return im


def m_uyku(t):
    first = t < .5
    im = canvas((50, 60, 130), (20, 20, 60)) if first else canvas((230, 90, 60), (140, 30, 30))
    if first:
        put(im, '😴', W / 2, 115 + 4 * S(t, 2), 115)
        caption(im, 'SADECE 5 DAKİKA', 'top')
        caption(im, 'UYUYAYIM')
    else:
        put(im, '😱', W / 2 + 5 * S(t, 8), 115, 115)
        caption(im, 'SAAT: 07:45', 'top')
        caption(im, 'ALARM ÇOKTAN ÇALDI')
    return im


def m_maas(t):
    im = canvas((60, 160, 90), (20, 90, 50))
    if t < .45:
        put(im, '💰', W / 2, 110 + 3 * S(t, 4), 115 + 6 * S(t, 4))
        caption(im, 'MAAŞ YATTI', 'top')
        caption(im, 'ZENGİNİM')
    else:
        p = (t - .45) / .55
        put(im, '💸', 40 + p * 190, 110 - 20 * math.sin(p * 3), 105, rot=-10 * S(t, 6))
        put(im, '😢', 60, 180, 55)
        caption(im, '3 SAAT SONRA', 'top')
        caption(im, 'MAAŞ NEREDE?')
    return im


def m_moai(t):
    im = canvas((170, 150, 120), (90, 75, 55))
    put(im, '🗿', W / 2, 112 + 5 * S(t, 1), 125, rot=3 * S(t, 1))
    caption(im, 'OKUDUM', 'top')
    caption(im, 'CEVAP YAZMAYACAĞIM')
    return im


def m_bekle(t):
    im = canvas((70, 70, 90), (20, 20, 35))
    put(im, '💀', W / 2 - 25, 115 + 3 * S(t, 1), 105)
    put(im, '⏳', W / 2 + 55, 115, 60, rot=0 if t < .5 else 180)
    caption(im, 'CEVAP BEKLİYORUM', 'top')
    caption(im, '2 SAAT OLDU')
    return im


def m_cay(t):
    im = canvas((200, 120, 70), (110, 50, 30))
    put(im, '☕', W / 2, 125, 105)
    for i in range(3):
        p = (t + i / 3) % 1
        put(im, '💨', W / 2 - 22 + i * 22 + 5 * math.sin(p * 6 + i), 85 - p * 40, 22 + 8 * p, alpha=1 - p)
    caption(im, 'HADİ GELİN', 'top')
    caption(im, 'ÇAYLAR BENDEN')
    return im


def m_internet(t):
    im = canvas((90, 150, 230), (30, 60, 130))
    put(im, '🐌', 40 + t * 160, 120 + 3 * S(t, 4), 80)
    put(im, '📶', W / 2, 60, 40, alpha=.5 + .5 * abs(S(t, 2)))
    caption(im, 'İNTERNET HIZIM', 'top')
    caption(im, 'ŞU AN')
    return im


def m_pazartesi(t):
    im = canvas((120, 130, 150), (50, 55, 75))
    put(im, '😩', W / 2 + 5 * S(t, 5), 118, 118, rot=4 * S(t, 5))
    caption(im, 'PAZARTESİ', 'top')
    caption(im, 'TEKRAR GELDİN')
    return im


def m_bidakika(t):
    im = canvas((240, 200, 90), (200, 130, 30))
    put(im, '🤨', W / 2, 115, 125 + 6 * max(0, S(t, 1)), rot=-8 * max(0, S(t, 1)))
    caption(im, 'BİR DAKİKA', 'top')
    caption(im, 'BU NE DEMEK?')
    return im


def m_kedi(t):
    im = canvas((120, 200, 160), (40, 110, 90))
    put(im, '🐱', W / 2 + 8 * S(t, 3), 115, 120, rot=7 * S(t, 3))
    caption(im, 'NE BAKIYON', 'top')
    caption(im, 'BEN KEDİYİM')
    return im


def m_pil(t):
    low = int(S(t, 3) > 0)
    im = canvas((70, 70, 80), (25, 25, 30))
    put(im, '🔋', W / 2, 115, 110, alpha=.45 if low else 1.0)
    put(im, '🥱', W / 2, 115, 50)
    caption(im, 'BATARYAM %1', 'top', color=(255, 90, 90) if low else (255, 255, 255))
    caption(im, 'ŞARJ ET BENİ')
    return im


def m_calis(t):
    im = canvas((100, 130, 200), (40, 50, 100))
    put(im, '💻', W / 2, 118, 115)
    put(im, '👀', W / 2 - 55 + 110 * (t < .5), 55, 38)
    caption(im, 'ÇALIŞIYOR GİBİ', 'top')
    caption(im, 'YAPIYORUM')
    return im


def m_eyvallah(t):
    im = canvas((255, 200, 90), (210, 120, 30))
    k = 1 + .12 * max(0, S(t, 2))
    put(im, '🤝', W / 2, 115, 120 * k)
    caption(im, 'EYVALLAH', 'top')
    caption(im, 'SAĞ OL')
    return im


def m_patla(t):
    im = canvas((255, 120, 80), (150, 30, 30))
    k = 1 + .2 * abs(S(t, 3))
    put(im, '💥', W / 2, 115, 150 * k, rot=15 * S(t, 2), alpha=.9)
    put(im, '🤯', W / 2, 115, 100 + 8 * S(t, 6))
    caption(im, 'BEYNİM PATLADI', 'bottom')
    return im


def make_react(ch, c1, c2, text, anim):
    """Tek emojili, hareketli tepki GIF'i üretir. anim: bounce, spin, pulse, shake, float, sway"""
    def fn(t):
        im = canvas(c1, c2)
        x, y, sz, rot, sy = W / 2, 108, 125, 0, 1
        if anim == 'bounce':
            y -= 18 * abs(S(t, 2)); sy = 1 + .08 * S(t, 4)
        elif anim == 'spin':
            rot = 360 * t
        elif anim == 'pulse':
            sz *= 1 + .18 * max(0, S(t, 2)) ** 2
        elif anim == 'shake':
            x += 8 * S(t, 6); rot = 8 * S(t, 6)
        elif anim == 'float':
            y += 8 * S(t, 1); rot = 5 * S(t, 1)
        elif anim == 'sway':
            x += 14 * S(t, 1); rot = 10 * S(t, 1)
        put(im, ch, x, y, sz, rot=rot, sy=sy)
        caption(im, text)
        return im
    return fn


# (ad, emoji, üst renk, alt renk, yazı, hareket, arama etiketleri)
EXTRA = [
    ('dans', '💃', (255, 120, 200), (120, 40, 180), 'DANS ZAMANI', 'sway', 'dans dance parti müzik eğlence'),
    ('muzik', '🎧', (80, 90, 240), (30, 20, 110), 'MÜZİK AÇ', 'bounce', 'müzik music kulaklık şarkı'),
    ('pizza', '🍕', (255, 190, 70), (210, 80, 40), 'PİZZA?', 'spin', 'pizza yemek food aç acıktım'),
    ('kahve', '☕', (180, 120, 80), (70, 40, 25), 'KAHVE MOLASI', 'float', 'kahve coffee mola break'),
    ('gol', '⚽', (70, 190, 90), (20, 100, 50), 'GOOOL!', 'bounce', 'gol goal futbol football maç'),
    ('kupa', '🏆', (255, 215, 90), (200, 130, 20), 'ŞAMPİYON', 'pulse', 'kupa şampiyon champion winner kazandım'),
    ('yagmur', '🌧️', (110, 140, 190), (40, 60, 110), 'YAĞMURLU', 'float', 'yağmur rain hava bulut'),
    ('gunes', '☀️', (120, 200, 255), (60, 130, 230), 'GÜNEŞ AÇTI', 'spin', 'güneş sun yaz sıcak'),
    ('yildiz', '⭐', (60, 40, 140), (20, 10, 60), 'YILDIZ GİBİSİN', 'pulse', 'yıldız star süper harikasın'),
    ('korku', '😱', (110, 70, 170), (40, 20, 80), 'KORKTUM', 'shake', 'korku scared fear şok'),
    ('duygu', '🥺', (255, 170, 190), (210, 90, 130), 'DUYGULANDIM', 'pulse', 'duygulandım touched ağlıyorum sevimli please'),
    ('hediye', '🎁', (255, 110, 120), (170, 30, 70), 'SANA HEDİYE', 'bounce', 'hediye gift doğum günü sürpriz'),
    ('geceler', '🌙', (50, 60, 140), (15, 15, 50), 'İYİ GECELER', 'float', 'iyi geceler good night gece uyku'),
    ('nazar', '🧿', (90, 170, 250), (20, 60, 160), 'NAZAR DEĞMESİN', 'pulse', 'nazar boncuğu evil eye maşallah'),
    ('guc', '💪', (255, 150, 80), (190, 60, 30), 'GÜÇLÜYÜM', 'pulse', 'güç spor kas strong gym'),
    ('bravo', '🙌', (90, 210, 190), (20, 120, 120), 'HARİKASIN', 'sway', 'bravo yaşasın hooray harika great'),
]
# Arama İngilizce de çalışsın diye eski GIF'lere İngilizce etiket
ENG = {
    'kalp': 'heart love', 'kahkaha': 'laugh funny lol', 'alkis': 'clap applause bravo', 'ates': 'fire hot awesome',
    'saskin': 'shocked surprised wow', 'aglama': 'cry sad tears', 'asik': 'in love crush', 'havali': 'cool sunglasses',
    'dusun': 'thinking hmm', 'super': 'thumbs up like great', 'selam': 'hello hi wave', 'parti': 'party celebrate confetti',
    'uyku': 'sleep goodnight tired', 'kizgin': 'angry mad', 'tesekkur': 'thanks thank you', 'opucuk': 'kiss',
    'gunaydin': 'good morning', 'tamam': 'ok okay', 'yangin': 'this is fine fire dog', 'drake': 'drake meme',
    'uyku5': 'sleep alarm snooze', 'maas': 'salary money', 'moai': 'stone statue read', 'bekle': 'waiting skeleton',
    'cay': 'tea', 'internet': 'slow internet wifi snail', 'pazartesi': 'monday work', 'bidakika': 'wait a minute sus',
    'kedi': 'cat', 'pil': 'battery tired low', 'calis': 'working computer office', 'eyvallah': 'respect handshake thanks',
    'patla': 'mind blown shock',
}

# ad, işlev, etiketler (arama için)
REACT = [
    ('kalp', r_kalp, 'kalp sevgi aşk love seni seviyorum'),
    ('kahkaha', r_kahkaha, 'gül kahkaha komik haha lol'),
    ('alkis', r_alkis, 'alkış bravo tebrikler'),
    ('ates', r_ates, 'ateş yanıyor harika fire'),
    ('saskin', r_saskin, 'şaşkın şok ne korku'),
    ('aglama', r_aglama, 'ağla üzgün hüzün'),
    ('asik', r_asik, 'aşık aşk kalp hayran'),
    ('havali', r_havali, 'havalı cool güneş gözlüğü'),
    ('dusun', r_dusun, 'düşün hmm acaba'),
    ('super', r_super, 'süper tamam harika like beğen'),
    ('selam', r_selam, 'selam merhaba el hello'),
    ('parti', r_parti, 'parti kutlama doğum günü konfeti'),
    ('uyku', r_uyku, 'uyku iyi geceler uyu gece'),
    ('kizgin', r_kizgin, 'kızgın sinir öfke'),
    ('tesekkur', r_tesekkur, 'teşekkür sağ ol eyvallah dua'),
    ('opucuk', r_opucuk, 'öpücük kiss sevgi'),
    ('gunaydin', r_gunaydin, 'günaydın sabah güneş'),
    ('tamam', r_tamam, 'tamam ok olur'),
]
REACT += [(n, make_react(e, c1, c2, tx, an), tg) for n, e, c1, c2, tx, an, tg in EXTRA]
MEME = [
    ('yangin', m_yangin, 'yangın iyiyim köpek this is fine'),
    ('drake', m_drake, 'erken yat telefon tercih'),
    ('uyku5', m_uyku, 'uyku alarm 5 dakika sabah'),
    ('maas', m_maas, 'maaş para zam'),
    ('moai', m_moai, 'moai taş heykel okudum cevap'),
    ('bekle', m_bekle, 'bekle cevap bekliyorum iskelet'),
    ('cay', m_cay, 'çay çaylar benden'),
    ('internet', m_internet, 'internet yavaş wifi salyangoz'),
    ('pazartesi', m_pazartesi, 'pazartesi iş hafta'),
    ('bidakika', m_bidakika, 'bir dakika ne şüphe'),
    ('kedi', m_kedi, 'kedi ne bakıyon'),
    ('pil', m_pil, 'pil batarya yorgun şarj'),
    ('calis', m_calis, 'çalış iş bilgisayar ofis'),
    ('eyvallah', m_eyvallah, 'eyvallah sağ ol el sıkış'),
    ('patla', m_patla, 'beyin patladı şok'),
]

if __name__ == '__main__':
    packs = [
        {'id': 'tepki', 'name': 'Tepki', 'icon': '😀', 'items': []},
        {'id': 'meme', 'name': 'Meme', 'icon': '🗿', 'items': []},
    ]
    total = 0
    for pack, lst in zip(packs, (REACT, MEME)):
        for name, fn, tags in lst:
            frames = [fn(i / N) for i in range(N)]
            size = save(name, frames)
            total += size
            pack['items'].append({'f': name + '.gif', 'w': W, 'h': W, 't': name + ' ' + tags + ' ' + ENG.get(name, '')})
            print('%-12s %5.1f KB' % (name, size / 1024))
    with open(os.path.join(OUT, 'manifest.json'), 'w', encoding='utf-8') as fh:
        json.dump({'packs': packs}, fh, ensure_ascii=False, indent=1)
    print('Toplam: %.2f MB' % (total / 1048576))
