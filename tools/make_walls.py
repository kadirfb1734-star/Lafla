#!/usr/bin/env python3
"""public/bg/<ad>.svg dosyalarından açık ve koyu temaya uyumlu sürümleri üretir:
   <ad>-light.svg  (gündüz: renkler açılır, yıldızlar kalkar)
   <ad>-dark.svg   (gece: renkler koyulaşır, yıldızlar parlak kalır)
Kullanım: python3 tools/make_walls.py"""
import re, glob, os, colorsys
BG = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'public', 'bg')
HEX = re.compile(r'#([0-9a-fA-F]{6}|[0-9a-fA-F]{3})\b')
STAR = re.compile(r'<circle[^>]*\sr="[0-2](?:\.\d+)?"[^>]*fill="#fff(?:fff)?"[^>]*/>')

def to_rgb(h):
    if len(h) == 3: h = ''.join(c * 2 for c in h)
    return [int(h[i:i + 2], 16) / 255 for i in (0, 2, 4)]
def to_hex(rgb):
    return '#' + ''.join('%02x' % max(0, min(255, round(v * 255))) for v in rgb)

def avg_l(svg):
    v = [colorsys.rgb_to_hls(*to_rgb(m.group(1)))[1] for m in HEX.finditer(svg)]
    return sum(v) / len(v) if v else 0.5

def tf(m, mode, k):
    r, g, b = to_rgb(m.group(1))
    h, l, s = colorsys.rgb_to_hls(r, g, b)
    if mode == 'dark':
        # koyu tonlar k kadar koyulaşır, parlak yerler (güneş, ay, bulut) ışıklı kalır
        if l < 0.65: l = l * k
        else: l = 0.65 * k + (l - 0.65) * (0.70 - 0.65 * k) / 0.35
        s = s * 0.95
    else:
        l = 0.40 + l * 0.56
        s = s * 0.82
    return to_hex(colorsys.hls_to_rgb(h, min(l, 0.97), min(s, 1)))

def convert(svg, mode):
    a = avg_l(svg)
    k = 0.40 if a > 0.40 else min(0.80, 0.40 + (0.40 - a) * 1.6)   # zaten karanlık görseller az koyulaşır
    out = []
    for part in re.split(r'(<[^>]*>)', svg):
        if STAR.fullmatch(part):
            if mode == 'light': continue          # gündüz yıldız yok
            out.append(part); continue            # gece yıldızlar olduğu gibi parlak
        out.append(HEX.sub(lambda m: tf(m, mode, k), part) if part.startswith('<') else part)
    return ''.join(out)

for p in sorted(glob.glob(os.path.join(BG, '*.svg'))):
    name = os.path.basename(p)[:-4]
    if name.endswith('-light') or name.endswith('-dark'): continue
    s = open(p, encoding='utf-8').read()
    for mode in ('light', 'dark'):
        open(os.path.join(BG, '%s-%s.svg' % (name, mode)), 'w', encoding='utf-8').write(convert(s, mode))
    print(name, 'ok')
