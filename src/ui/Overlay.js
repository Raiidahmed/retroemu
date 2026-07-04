import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));

// Blits text into an RGBA framebuffer using the pre-rendered VCR_OSD_MONO alpha
// atlas (assets/font-vcr.json). No image decoder needed — the atlas stores raw
// per-glyph alpha bytes. Used for the channel-number overlay in SDL / pixel
// image modes, where we control real pixels.
export class FontOverlay {
  constructor() {
    try {
      const path = join(__dirname, '..', '..', 'assets', 'font-vcr.json');
      this.atlas = JSON.parse(readFileSync(path, 'utf8'));
      for (const g of Object.values(this.atlas.glyphs)) {
        g.alpha = Buffer.from(g.bits, 'base64');
      }
    } catch {
      this.atlas = null; // overlay silently disabled if asset missing
    }
  }

  available() {
    return !!this.atlas;
  }

  textWidth(text, scale) {
    if (!this.atlas) return 0;
    let w = 0;
    for (const ch of text) {
      const g = this.atlas.glyphs[ch] || this.atlas.glyphs[' '];
      w += g.w * scale;
    }
    return w;
  }

  // Draw `text` at (x, y) top-left into an RGBA Uint8(Clamped)Array of given
  // dimensions. color = [r,g,b]. Integer `scale` enlarges glyphs. A 1px dark
  // shadow keeps it legible over bright frames.
  draw(rgba, fbW, fbH, text, { x, y, color = [100, 220, 60], scale = 1 } = {}) {
    if (!this.atlas) return;
    const h = this.atlas.height;
    let penX = x;
    for (const ch of text) {
      const g = this.atlas.glyphs[ch] || this.atlas.glyphs[' '];
      if (g && g.alpha) {
        for (let gy = 0; gy < h; gy++) {
          for (let gx = 0; gx < g.w; gx++) {
            if (g.alpha[gy * g.w + gx] <= 110) continue;
            for (let sy = 0; sy < scale; sy++) {
              for (let sx = 0; sx < scale; sx++) {
                this._px(rgba, fbW, fbH, penX + gx * scale + sx + 1, y + gy * scale + sy + 1, 0, 0, 0); // shadow
                this._px(rgba, fbW, fbH, penX + gx * scale + sx, y + gy * scale + sy, color[0], color[1], color[2]);
              }
            }
          }
        }
      }
      penX += g.w * scale;
    }
  }

  _px(rgba, fbW, fbH, x, y, r, g, b) {
    if (x < 0 || y < 0 || x >= fbW || y >= fbH) return;
    const o = (y * fbW + x) * 4;
    rgba[o] = r; rgba[o + 1] = g; rgba[o + 2] = b; rgba[o + 3] = 255;
  }
}
