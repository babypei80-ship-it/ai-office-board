#!/usr/bin/env python3
"""本地生成 PWA 图标（Pillow 绘制，不调用任何出图服务）。

输出到 web/icons/：
  icon-192.png / icon-512.png        圆角方形，any 用途
  icon-maskable-512.png              满底色 + 内容在 80% 安全区内，maskable 用途
  apple-touch-icon.png (180)         iOS 主屏幕，满底色不透明
  favicon-32.png                     浏览器标签页
  badge-96.png                       安卓通知栏单色小图标（白色 + 透明）
用法：python3 tools/build_pwa_icons.py
"""
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

WEB = Path(__file__).resolve().parent.parent
OUT = WEB / "icons"
FONT = "/usr/share/fonts/truetype/sand-box/google/Inter/Inter-VariableFont_opsz,wght.ttf"
TOP = (45, 56, 52)      # 与 .brand-mark 渐变一致 #2d3834
BOTTOM = (77, 93, 86)   # #4d5d56
INK = (246, 239, 227)   # #f6efe3
DOT = (34, 165, 101)    # 进行中绿 #22a565


def font(px):
    f = ImageFont.truetype(FONT, px)
    try:
        f.set_variation_by_axes([32, 800])  # opsz, wght
    except Exception:
        pass
    return f


def gradient(size):
    img = Image.new("RGB", (size, size))
    d = ImageDraw.Draw(img)
    for y in range(size):
        t = y / max(1, size - 1)
        d.line([(0, y), (size, y)], fill=tuple(round(a + (b - a) * t) for a, b in zip(TOP, BOTTOM)))
    return img


def draw_mark(img, content_scale):
    """在画布中央画 “AI” + 状态绿点；content_scale 为内容占画布比例。"""
    size = img.width
    d = ImageDraw.Draw(img)
    box = size * content_scale
    f = font(round(box * 0.46))
    bbox = d.textbbox((0, 0), "AI", font=f)
    w, h = bbox[2] - bbox[0], bbox[3] - bbox[1]
    x = (size - w) / 2 - bbox[0]
    y = (size - h) / 2 - bbox[1] - box * 0.03
    d.text((x, y), "AI", font=f, fill=INK)
    r = box * 0.07
    cx, cy = size / 2 + w / 2 + r * 0.6, (size - h) / 2 - box * 0.03 + r * 0.4
    d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=DOT)
    # 底部一条“工位桌面”细线，增加辨识度
    lw = box * 0.5
    ly = size / 2 + h / 2 + box * 0.08
    d.rounded_rectangle([size / 2 - lw / 2, ly, size / 2 + lw / 2, ly + box * 0.045], radius=box * 0.02, fill=INK)


def rounded(size, radius_ratio=0.22):
    base = gradient(size)
    draw_mark(base, 0.82)
    mask = Image.new("L", (size, size), 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, size - 1, size - 1], radius=round(size * radius_ratio), fill=255)
    out = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    out.paste(base, (0, 0), mask)
    return out


def full_bleed(size, content_scale):
    img = gradient(size)
    draw_mark(img, content_scale)
    return img


def badge(size):
    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    f = font(round(size * 0.5))
    bbox = d.textbbox((0, 0), "AI", font=f)
    w, h = bbox[2] - bbox[0], bbox[3] - bbox[1]
    d.text(((size - w) / 2 - bbox[0], (size - h) / 2 - bbox[1]), "AI", font=f, fill=(255, 255, 255, 255))
    return img


def main():
    OUT.mkdir(exist_ok=True)
    big = rounded(1024)
    big.resize((512, 512), Image.LANCZOS).save(OUT / "icon-512.png", optimize=True)
    big.resize((192, 192), Image.LANCZOS).save(OUT / "icon-192.png", optimize=True)
    big.resize((32, 32), Image.LANCZOS).save(OUT / "favicon-32.png", optimize=True)
    # maskable：内容缩到 ~62%，保证落在 80% 直径安全圆内
    full_bleed(1024, 0.62).resize((512, 512), Image.LANCZOS).save(OUT / "icon-maskable-512.png", optimize=True)
    full_bleed(1024, 0.62).resize((192, 192), Image.LANCZOS).save(OUT / "icon-maskable-192.png", optimize=True)
    # iOS 会自己加圆角，且不支持透明：用满底色
    full_bleed(720, 0.78).resize((180, 180), Image.LANCZOS).save(OUT / "apple-touch-icon.png", optimize=True)
    badge(96).save(OUT / "badge-96.png", optimize=True)
    for p in sorted(OUT.glob("*.png")):
        with Image.open(p) as im:
            print(p.relative_to(WEB), im.size, im.mode, p.stat().st_size)


if __name__ == "__main__":
    main()
