# Generates the 1024px app icon used by `npx tauri icon src-tauri/icons/app-icon.png`.
# Mint squircle, white two-pane window, folder badge. Drawn at 4x and downsampled for smooth edges.
from PIL import Image, ImageDraw, ImageFilter

S = 1024
K = 4  # supersampling
W = S * K


def lerp(a, b, t):
    return tuple(round(a[i] + (b[i] - a[i]) * t) for i in range(len(a)))


def rr(d, box, r, fill):
    d.rounded_rectangle([v * K for v in box], radius=r * K, fill=fill)


MINT_TOP = (134, 239, 205)  # light mint
MINT_BOT = (22, 170, 140)  # deep mint
INK = (13, 92, 79)  # dark teal for lines
ACCENT = (20, 150, 122)

# Background: vertical mint gradient clipped to a macOS-style squircle (824px box, 100px margin).
grad = Image.new("RGBA", (W, W))
gd = ImageDraw.Draw(grad)
for y in range(W):
    gd.line([(0, y), (W, y)], fill=lerp(MINT_TOP, MINT_BOT, y / W) + (255,))
mask = Image.new("L", (W, W), 0)
ImageDraw.Draw(mask).rounded_rectangle([100 * K, 100 * K, 924 * K, 924 * K], radius=185 * K, fill=255)
im = Image.new("RGBA", (W, W), (0, 0, 0, 0))
im.paste(grad, (0, 0), mask)

# Soft shadow under the window card.
sh = Image.new("RGBA", (W, W), (0, 0, 0, 0))
ImageDraw.Draw(sh).rounded_rectangle([212 * K, 300 * K, 812 * K, 770 * K], radius=56 * K, fill=(6, 60, 50, 110))
sh = sh.filter(ImageFilter.GaussianBlur(22 * K))
im = Image.alpha_composite(im, sh)

d = ImageDraw.Draw(im)
# Window card
rr(d, (200, 270, 824, 750), 56, (255, 255, 255, 255))
# Title bar strip
rr(d, (200, 270, 824, 350), 56, (232, 250, 244, 255))
d.rectangle([200 * K, 320 * K, 824 * K, 350 * K], fill=(232, 250, 244, 255))
for i, c in enumerate([(255, 120, 110), (255, 196, 84), (74, 205, 140)]):
    cx, cy = 250 + i * 46, 310
    d.ellipse([(cx - 14) * K, (cy - 14) * K, (cx + 14) * K, (cy + 14) * K], fill=c + (255,))
# Divider between the two panes
d.rectangle([509 * K, 350 * K, 515 * K, 750 * K], fill=(206, 238, 228, 255))
# Rows: left and right pane
for x0, x1, hi in ((236, 480, 1), (544, 790, 3)):
    for j in range(5):
        y = 388 + j * 66
        if j == hi:
            rr(d, (x0 - 12, y - 14, x1 + 4, y + 40), 14, (196, 243, 226, 255))
        rr(d, (x0, y, x0 + 26, y + 26), 7, ACCENT + (255,) if j < 2 else (150, 214, 196, 255))
        w = (x1 - x0 - 44) * (0.9 if j % 2 == 0 else 0.65)
        rr(d, (x0 + 40, y + 5, x0 + 40 + w, y + 21), 8, INK + (255,) if j == hi else (120, 160, 150, 255))

# Folder badge (bottom-right), overlapping the card.
fx, fy = 590, 600
shadow = Image.new("RGBA", (W, W), (0, 0, 0, 0))
ImageDraw.Draw(shadow).rounded_rectangle([(fx + 6) * K, (fy + 40) * K, (fx + 270) * K, (fy + 236) * K], radius=36 * K, fill=(6, 60, 50, 120))
shadow = shadow.filter(ImageFilter.GaussianBlur(14 * K))
im = Image.alpha_composite(im, shadow)
d = ImageDraw.Draw(im)
rr(d, (fx, fy, fx + 120, fy + 60), 22, (255, 214, 102, 255))  # tab
rr(d, (fx, fy + 30, fx + 264, fy + 222), 34, (255, 200, 64, 255))  # back
rr(d, (fx, fy + 64, fx + 264, fy + 222), 34, (255, 222, 120, 255))  # front
rr(d, (fx + 34, fy + 120, fx + 150, fy + 138), 9, (214, 150, 20, 255))

im = im.resize((S, S), Image.LANCZOS)
im.save("src-tauri/icons/app-icon.png")
