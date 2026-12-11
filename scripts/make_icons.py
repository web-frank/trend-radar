#!/usr/bin/env python3
"""Regenerate app/icons/*.png from app/icons/icon.svg (needs rsvg-convert or cairosvg, plus Pillow).

Output PNGs are rebuilt pixel by pixel, so they carry no EXIF or other metadata.
"""
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

from PIL import Image

ICONS = Path(__file__).resolve().parent.parent / "app" / "icons"
SVG = ICONS / "icon.svg"
SIZES = {"icon-512": 512, "icon-192": 192, "icon-180": 180, "favicon": 64}
BG = (61, 99, 245)


def render(size: int, out: Path) -> None:
    if shutil.which("rsvg-convert"):
        subprocess.run(["rsvg-convert", "-w", str(size), "-h", str(size), str(SVG), "-o", str(out)], check=True)
        return
    try:
        import cairosvg
    except ImportError:
        sys.exit("Install rsvg-convert (librsvg) or `pip install cairosvg`")
    cairosvg.svg2png(url=str(SVG), write_to=str(out), output_width=size, output_height=size)


def main() -> None:
    with tempfile.TemporaryDirectory() as tmp:
        for name, size in SIZES.items():
            raw = Path(tmp) / f"{name}.png"
            render(size, raw)
            im = Image.open(raw).convert("RGBA")
            flat = Image.new("RGB", im.size, BG)
            flat.paste(im, mask=im.split()[3])
            clean = Image.new("RGB", flat.size)
            clean.putdata(list(flat.getdata()))  # drops all metadata
            clean.save(ICONS / f"{name}.png", format="PNG", optimize=True)
            print("wrote", ICONS / f"{name}.png")


if __name__ == "__main__":
    main()
