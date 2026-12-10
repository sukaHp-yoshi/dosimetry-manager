# -*- coding: utf-8 -*-
"""問診票記入ソフトのアイコン(緑の角丸 + 白い用紙と鉛筆)を生成: icon_entry.ico / static/entry-icon.png"""
import math
from PIL import Image, ImageDraw

N = 1024
img = Image.new("RGBA", (N, N), (0, 0, 0, 0))
bg = Image.new("RGBA", (N, N))
px = bg.load()
c1, c2 = (34, 197, 151), (7, 82, 74)
for y in range(N):
    for x in range(N):
        t = (x + y) / (2 * N)
        px[x, y] = tuple(int(c1[i] + (c2[i] - c1[i]) * t) for i in range(3)) + (255,)
m = Image.new("L", (N, N), 0)
ImageDraw.Draw(m).rounded_rectangle((0, 0, N - 1, N - 1), radius=230, fill=255)
img.paste(bg, (0, 0), m)
d = ImageDraw.Draw(img)
# 用紙(右上の角を折る)
d.polygon([(250, 170), (650, 170), (780, 300), (780, 850), (250, 850)], fill=(255, 255, 255, 255))
d.polygon([(650, 170), (650, 300), (780, 300)], fill=(190, 225, 214, 255))
d.rounded_rectangle((250, 170, 280, 850), radius=10, fill=(255, 255, 255, 255))
# 罫線と見出し
d.rounded_rectangle((340, 380, 600, 412), radius=16, fill=(15, 138, 106, 255))
for y in (500, 590, 680):
    d.rounded_rectangle((340, y, 690, y + 26), radius=13, fill=(190, 215, 207, 255))
# 鉛筆(左下から右上へ45度)
def rot(pts, ang, c):
    s, co = math.sin(ang), math.cos(ang)
    return [(c[0] + (x - c[0]) * co - (y - c[1]) * s, c[1] + (x - c[0]) * s + (y - c[1]) * co) for x, y in pts]
cx, cy, L, W = 690, 700, 330, 74
body = [(cx - W / 2, cy - L), (cx + W / 2, cy - L), (cx + W / 2, cy), (cx - W / 2, cy)]
tip = [(cx - W / 2, cy), (cx + W / 2, cy), (cx, cy + 110)]
cap = [(cx - W / 2, cy - L - 50), (cx + W / 2, cy - L - 50), (cx + W / 2, cy - L), (cx - W / 2, cy - L)]
ang = math.radians(40)
d.polygon(rot(body, ang, (cx, cy)), fill=(255, 176, 32, 255), outline=(7, 82, 74, 255), width=10)
d.polygon(rot(tip, ang, (cx, cy)), fill=(250, 226, 190, 255), outline=(7, 82, 74, 255), width=10)
d.polygon(rot(cap, ang, (cx, cy)), fill=(236, 92, 92, 255), outline=(7, 82, 74, 255), width=10)
img.resize((256, 256), Image.LANCZOS).save("static/entry-icon.png")
img.save("icon_entry.ico", sizes=[(256, 256), (128, 128), (64, 64), (48, 48), (32, 32), (16, 16)])
img.resize((600, 600), Image.LANCZOS).save("preview_entry.png")
print("ok")
