#!/usr/bin/env python3
"""Generate the disk icon for the fnOS desktop and app center."""

from pathlib import Path

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parents[1]
SIZE = 1200
SCALE = SIZE / 40


def pixels(*values):
    return tuple(round(value * SCALE) for value in values)


def main():
    icon = Image.new("RGBA", (SIZE, SIZE))
    draw = ImageDraw.Draw(icon)
    green = (16, 99, 78)
    white = (255, 255, 255)
    muted_white = tuple(round(0.55 * 255 + 0.45 * value) for value in green)
    draw.rounded_rectangle((0, 0, SIZE - 1, SIZE - 1), radius=pixels(12)[0], fill=green)
    draw.rounded_rectangle(pixels(8.5, 11, 31.5, 29), radius=pixels(5)[0], outline=white, width=pixels(2)[0])
    draw.rounded_rectangle(pixels(13.5, 22, 16.5, 24), radius=pixels(1)[0], fill=white)
    draw.rounded_rectangle(pixels(18.5, 22, 26.5, 24), radius=pixels(1)[0], fill=muted_white)

    images = ROOT / "app" / "ui" / "images"
    images.mkdir(parents=True, exist_ok=True)
    large = icon.resize((256, 256), Image.Resampling.LANCZOS)
    for path in (ROOT / "ICON.PNG", ROOT / "ICON_256.PNG", images / "icon_256.png"):
        large.save(path)
    icon.resize((64, 64), Image.Resampling.LANCZOS).save(images / "icon_64.png")


if __name__ == "__main__":
    main()

