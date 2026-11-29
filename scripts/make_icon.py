# Generates the 1024px app icon used by `npx tauri icon src-tauri/icons/app-icon.png`.
# Mint squircle with a geometric white "파" built from rounded strokes. Drawn at 4x and downsampled.
from PIL import Image, ImageDraw, ImageFilter

S = 1024
K = 4  # supersampling
W = S * K
SW = 54  # stroke width


def lerp(a, b, t):
    return tuple(round(a[i] + (b[i] - a[i]) * t) for i in range(len(a)))


MINT_TOP = (110, 231, 196)
MINT_BOT = (16, 163, 134)

# Background: vertical mint gradient clipped to a macOS-style squircle (824px box, 100px margin).
grad = Image.new("RGBA", (W, W))
gd = ImageDraw.Draw(grad)
for y in range(W):
    gd.line([(0, y), (W, y)], fill=lerp(MINT_TOP, MINT_BOT, y / W) + (255,))
mask = Image.new("L", (W, W), 0)
ImageDraw.Draw(mask).rounded_rectangle([100 * K, 100 * K, 924 * K, 924 * K], radius=185 * K, fill=255)
im = Image.new("RGBA", (W, W), (0, 0, 0, 0))
im.paste(grad, (0, 0), mask)

# Glyph strokes: (x0, y0, x1, y1) centre lines; horizontal or vertical, rounded caps.
P = [
    (300, 352, 536, 352),  # ㅍ top
    (370, 352, 370, 640),  # ㅍ left stem
    (466, 352, 466, 640),  # ㅍ right stem
    (284, 640, 552, 640),  # ㅍ bottom
    (650, 296, 650, 728),  # ㅏ stem
    (650, 496, 736, 496),  # ㅏ stub
]


def glyph(fill, dx=0, dy=0):
    layer = Image.new("RGBA", (W, W), (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    h = SW / 2
    for x0, y0, x1, y1 in P:
        box = [(x0 - h + dx) * K, (y0 - h + dy) * K, (x1 + h + dx) * K, (y1 + h + dy) * K]
        d.rounded_rectangle(box, radius=h * K, fill=fill)
    return layer


shadow = glyph((5, 70, 58, 70), 0, 10).filter(ImageFilter.GaussianBlur(14 * K))
im = Image.alpha_composite(im, shadow)
im = Image.alpha_composite(im, glyph((255, 255, 255, 255)))

im = im.resize((S, S), Image.LANCZOS)
im.save("src-tauri/icons/app-icon.png")
