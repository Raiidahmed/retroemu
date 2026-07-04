#!/usr/bin/env python3
# One-time: rasterize the VCR_OSD_MONO glyphs we need (digits, space, "CH", "-")
# into a compact JSON alpha-bitmap atlas the JS runtime can blit without any
# image decoder. Run with a Python that has Pillow:
#   python3 scripts/gen-font-atlas.py
# Output: assets/font-vcr.json

import base64
import json
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
FONT = ROOT / "assets" / "VCR_OSD_MONO.ttf"
OUT = ROOT / "assets" / "font-vcr.json"

# Small pixel height suited to native retro framebuffers (~224px tall).
PX = 14
CHARS = "0123456789 CH-"


def main():
    font = ImageFont.truetype(str(FONT), PX)
    ascent, descent = font.getmetrics()
    height = ascent + descent

    glyphs = {}
    for ch in CHARS:
        # measure advance width
        box = font.getbbox(ch)
        w = max(1, box[2] - box[0]) if ch != " " else PX // 2
        # render onto an L (alpha) image
        img = Image.new("L", (w + 2, height), 0)
        d = ImageDraw.Draw(img)
        d.text((-box[0] + 1, 0), ch, font=font, fill=255)
        aw = img.width
        alpha = img.tobytes()  # row-major, aw*height bytes
        glyphs[ch] = {
            "w": aw,
            "bits": base64.b64encode(alpha).decode("ascii"),
        }

    OUT.write_text(json.dumps({"height": height, "glyphs": glyphs}))
    print(f"wrote {OUT} — {len(CHARS)} glyphs, height {height}px")


if __name__ == "__main__":
    main()
