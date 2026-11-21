# Generates the 1024px app icon (two panes + tree) used by `npx tauri icon`.
from PIL import Image, ImageDraw
S = 1024
im = Image.new("RGBA", (S, S), (0, 0, 0, 0))
d = ImageDraw.Draw(im)
d.rounded_rectangle([40, 40, S - 40, S - 40], radius=200, fill=(21, 27, 34, 255))
# left tree strip
d.rounded_rectangle([130, 170, 360, 860], radius=40, fill=(34, 44, 56, 255))
for i, (x, w) in enumerate([(170, 150), (210, 110), (210, 110), (250, 80), (170, 150)]):
    y = 230 + i * 120
    d.rounded_rectangle([x, y, x + w, y + 50], radius=16, fill=(127, 176, 255, 255) if i == 2 else (154, 167, 180, 255))
# two panes
for x0 in (400, 660):
    d.rounded_rectangle([x0, 170, x0 + 230, 860], radius=40, fill=(30, 40, 54, 255))
    d.rounded_rectangle([x0 + 30, 210, x0 + 200, 280], radius=18, fill=(91, 157, 255, 255))
    for j in range(5):
        y = 330 + j * 100
        d.rounded_rectangle([x0 + 30, y, x0 + 200, y + 46], radius=14, fill=(201, 211, 221, 255) if j != 1 else (255, 184, 107, 255))
im.save("src-tauri/icons/app-icon.png")
