#!/usr/bin/env python3
"""用自带的桌宠图做 Windows 图标：python3 scripts/icon/make-icon.py（要 Pillow），写 apps/desktop/build/paldock.ico。
48 及以上放全身，32 及以下只放头，不然看不清。图换了就重跑一次，生成的文件跟着提交。"""
from pathlib import Path
from PIL import Image

root = Path(__file__).resolve().parents[2]
full = Image.open(root / 'apps/desktop/static/courier/idle.png').convert('RGBA')
body = full.crop(full.getchannel('A').getbbox())
head = full.crop((42, 8, 226, 128))


def square(image, size):
    side = max(image.size)
    canvas = Image.new('RGBA', (side, side))
    canvas.paste(image, ((side - image.width) // 2, (side - image.height) // 2))
    return canvas.resize((size, size), Image.LANCZOS)


sizes = [256, 128, 64, 48, 32, 24, 20, 16]
images = [square(body if size >= 48 else head, size) for size in sizes]
images[0].save(root / 'apps/desktop/build/paldock.ico', sizes=[(s, s) for s in sizes], append_images=images[1:])
