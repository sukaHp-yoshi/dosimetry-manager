# -*- coding: utf-8 -*-
"""管理ソフトのアイコン(濃紺の角丸 + 白い線量計のメーター)を生成: icon.ico / static/icon.png / preview.png"""
import math
from PIL import Image, ImageDraw

N = 1024
img = Image.new("RGBA", (N, N), (0, 0, 0, 0))
bg = Image.new("RGBA", (N, N))
px = bg.load()
c1, c2 = (29, 111, 165), (9, 37, 66)
for y in range(N):
    for x in range(N):
        t = (x + y) / (2 * N)
        px[x, y] = tuple(int(c1[i] + (c2[i] - c1[i]) * t) for i in range(3)) + (255,)
m = Image.new("L", (N, N), 0)
ImageDraw.Draw(m).rounded_rectangle((0, 0, N - 1, N - 1), radius=230, fill=255)
img.paste(bg, (0, 0), m)
d = ImageDraw.Draw(img)
cx, cy, R, W = N // 2, N // 2 + 40, 330, 96
box = (cx - R, cy - R, cx + R, cy + R)
d.arc(box, 135, 405, fill=(255, 255, 255, 255), width=W)           # メーターの弧(白)
d.arc(box, 345, 405, fill=(255, 176, 32, 255), width=W)            # 高線量側(琥珀)
for a in (135, 405):                                                  # 弧の両端を丸める
    x = cx + (R - W / 2) * math.cos(math.radians(a)); y = cy + (R - W / 2) * math.sin(math.radians(a))
    d.ellipse((x - W / 2, y - W / 2, x + W / 2, y + W / 2), fill=(255, 176, 32, 255) if a == 405 else (255, 255, 255, 255))
ang = math.radians(300)                                               # 針
tx, ty = cx + (R - 110) * math.cos(ang), cy + (R - 110) * math.sin(ang)
d.line([(cx, cy), (tx, ty)], fill=(255, 255, 255, 255), width=60)
d.ellipse((tx - 30, ty - 30, tx + 30, ty + 30), fill=(255, 255, 255, 255))
d.ellipse((cx - 78, cy - 78, cx + 78, cy + 78), fill=(255, 255, 255, 255))
d.ellipse((cx - 36, cy - 36, cx + 36, cy + 36), fill=(29, 111, 165, 255))
img.resize((256, 256), Image.LANCZOS).save("static/icon.png")
img.save("icon.ico", sizes=[(256, 256), (128, 128), (64, 64), (48, 48), (32, 32), (16, 16)])
img.resize((600, 600), Image.LANCZOS).save("preview.png")
