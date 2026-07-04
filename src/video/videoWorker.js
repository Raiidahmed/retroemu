import { parentPort } from 'worker_threads';

// Canvas modes
const CHAFA_CANVAS_MODE_TRUECOLOR = 0;
const CHAFA_CANVAS_MODE_INDEXED_256 = 1;
const CHAFA_CANVAS_MODE_INDEXED_16 = 3;
const CHAFA_CANVAS_MODE_FGBG = 5;

// Pixel modes
const CHAFA_PIXEL_MODE_SYMBOLS = 0;
const CHAFA_PIXEL_MODE_SIXELS = 1;
const CHAFA_PIXEL_MODE_KITTY = 2;
const CHAFA_PIXEL_MODE_ITERM2 = 3;

const PIXEL_MODES = {
  symbols: CHAFA_PIXEL_MODE_SYMBOLS,
  sixel: CHAFA_PIXEL_MODE_SIXELS,
  kitty: CHAFA_PIXEL_MODE_KITTY,
  iterm: CHAFA_PIXEL_MODE_ITERM2,
};
const PIXEL_MODE_NAMES = ['symbols', 'sixel', 'kitty', 'iterm'];

// Synthetic environments used to build a term info when the user forces a
// pixel mode their real TERM doesn't advertise (chafa emits nothing if the
// term info lacks the mode's sequences).
const FORCED_MODE_ENVS = {
  kitty: { TERM: 'xterm-kitty' },
  iterm: { TERM: 'xterm-256color', TERM_PROGRAM: 'iTerm.app' },
  sixel: { TERM: 'foot' },
};

// Color spaces
const CHAFA_COLOR_SPACE_DIN99D = 1;

// Dither modes
const CHAFA_DITHER_MODE_NONE = 0;
const CHAFA_DITHER_MODE_DIFFUSION = 2;

// Optimization flags (bitmask)
const CHAFA_OPTIMIZATION_NONE = 0;
const CHAFA_OPTIMIZATION_REUSE_ATTRIBUTES = 1;  // Suppress redundant SGR control sequences
const CHAFA_OPTIMIZATION_SKIP_CELLS = 2;        // Reserved for future use
const CHAFA_OPTIMIZATION_REPEAT_CELLS = 4;      // Use REP sequence for repeated cells
const CHAFA_OPTIMIZATION_ALL = 7;               // All optimizations enabled

// Symbol tags - bitmask flags
const CHAFA_SYMBOL_TAG_SPACE     = 0x1;
const CHAFA_SYMBOL_TAG_SOLID     = 0x2;
const CHAFA_SYMBOL_TAG_STIPPLE   = 0x4;
const CHAFA_SYMBOL_TAG_BLOCK     = 0x8;
const CHAFA_SYMBOL_TAG_BORDER    = 0x10;
const CHAFA_SYMBOL_TAG_QUAD      = 0x80;
const CHAFA_SYMBOL_TAG_VHALF     = 0x200;
const CHAFA_SYMBOL_TAG_BRAILLE   = 0x800;
const CHAFA_SYMBOL_TAG_ASCII     = 0x4000;
const CHAFA_SYMBOL_TAG_SEXTANT   = 0x400000;
const CHAFA_SYMBOL_TAG_OCTANT    = 0x4000000;

// Symbol set definitions
const SYMBOL_SETS = {
  block:         CHAFA_SYMBOL_TAG_SPACE | CHAFA_SYMBOL_TAG_BLOCK | CHAFA_SYMBOL_TAG_BORDER,
  half:          CHAFA_SYMBOL_TAG_SPACE | CHAFA_SYMBOL_TAG_VHALF,
  ascii:         CHAFA_SYMBOL_TAG_SPACE | CHAFA_SYMBOL_TAG_ASCII,
  'ascii+block': CHAFA_SYMBOL_TAG_SPACE | CHAFA_SYMBOL_TAG_BLOCK | CHAFA_SYMBOL_TAG_ASCII,
  solid:      CHAFA_SYMBOL_TAG_SPACE,
  stipple:    CHAFA_SYMBOL_TAG_SPACE | CHAFA_SYMBOL_TAG_SOLID | CHAFA_SYMBOL_TAG_STIPPLE,
  quad:       CHAFA_SYMBOL_TAG_SPACE | CHAFA_SYMBOL_TAG_QUAD,
  sextant:    CHAFA_SYMBOL_TAG_SPACE | CHAFA_SYMBOL_TAG_SEXTANT,
  octant:     CHAFA_SYMBOL_TAG_SPACE | CHAFA_SYMBOL_TAG_OCTANT,
  braille:    CHAFA_SYMBOL_TAG_BRAILLE,
};

// Color mode definitions
const COLOR_MODES = {
  'true': CHAFA_CANVAS_MODE_TRUECOLOR,
  '256':  CHAFA_CANVAS_MODE_INDEXED_256,
  '16':   CHAFA_CANVAS_MODE_INDEXED_16,
  '2':    CHAFA_CANVAS_MODE_FGBG,
};

let chafa = null;
let canvasConfig = 0;
let symbolMap = 0;
let canvas = 0;
let lastWidth = 0;
let lastHeight = 0;

// Current settings
let lastSymbols = '';
let lastColors = '';
let lastFgOnly = false;
let lastDither = false;
let lastPixelMode = -1;
let lastCellW = 0;
let lastCellH = 0;

// Terminal info state (set up once via 'configure' message)
let termDb = 0;
let termInfo = 0;
let pixelMode = CHAFA_PIXEL_MODE_SYMBOLS;
let cellW = 10;
let cellH = 20;

// Marshal an env object into a NULL-terminated char** in the chafa heap
function buildEnvp(env) {
  const entries = Object.entries(env).filter(([, v]) => typeof v === 'string');
  const strPtrs = entries.map(([k, v]) => {
    const s = `${k}=${v}`;
    const len = chafa.lengthBytesUTF8(s) + 1;
    const p = chafa._malloc(len);
    chafa.stringToUTF8(s, p, len);
    return p;
  });
  const envpPtr = chafa._malloc((strPtrs.length + 1) * 4);
  strPtrs.forEach((p, i) => chafa.setValue(envpPtr + i * 4, p, 'i32'));
  chafa.setValue(envpPtr + strPtrs.length * 4, 0, 'i32');
  return { envpPtr, strPtrs };
}

function detectTermInfo(env) {
  if (termDb) chafa._chafa_term_db_unref(termDb);
  termDb = chafa._chafa_term_db_new();
  const envp = buildEnvp(env);
  const info = chafa._chafa_term_db_detect(termDb, envp.envpPtr);
  envp.strPtrs.forEach(p => chafa._free(p));
  chafa._free(envp.envpPtr);
  return info;
}

// Resolve the requested pixel mode ('auto'|'kitty'|'sixel'|'iterm'|'symbols')
// against the real environment, building a matching term info.
function configure(requestedMode, envSnapshot, cw, ch) {
  cellW = cw > 0 ? cw : 10;
  cellH = ch > 0 ? ch : 20;

  if (requestedMode === 'auto') {
    termInfo = detectTermInfo(envSnapshot);
    pixelMode = chafa._chafa_term_info_get_best_pixel_mode(termInfo);
  } else if (requestedMode === 'symbols' || !(requestedMode in FORCED_MODE_ENVS)) {
    termInfo = detectTermInfo(envSnapshot);
    pixelMode = CHAFA_PIXEL_MODE_SYMBOLS;
  } else {
    // Forced pixel mode: detect against a synthetic env known to support it.
    // The real env is deliberately excluded — leftover vars (KITTY_WINDOW_ID
    // etc.) could steer detection back to a different terminal.
    termInfo = detectTermInfo({ COLORTERM: 'truecolor', ...FORCED_MODE_ENVS[requestedMode] });
    pixelMode = PIXEL_MODES[requestedMode];
  }

  parentPort.postMessage({ type: 'configured', pixelMode: PIXEL_MODE_NAMES[pixelMode] });
}

const MATRIX_CHARS = ' ｦｱｳｴｵｶｷｸｹｺｻｼｽｾｿﾀﾁﾂﾃﾄﾅﾆﾇﾈﾉﾊﾋﾌﾍﾎﾏﾐﾑﾒﾓﾔﾕﾖﾗﾘﾙﾚﾛﾜﾝ0123456789█';

// Register glyph bitmaps for each matrix character so chafa can do
// proper pixel-to-glyph shape matching with these custom code points.
function addMatrixGlyphs() {
  const GLYPH_W = 8;
  const GLYPH_H = 8;
  const totalPixels = GLYPH_W * GLYPH_H;
  const bufSize = totalPixels * 4;
  const stride = GLYPH_W * 4;

  for (let i = 0; i < MATRIX_CHARS.length; i++) {
    const codePoint = MATRIX_CHARS.codePointAt(i);
    // Space (index 0) gets 0% density, last char gets ~100%
    const density = i / (MATRIX_CHARS.length - 1);
    const fillCount = Math.round(density * totalPixels);

    // Build a deterministic scatter pattern seeded by character index
    const order = Array.from({ length: totalPixels }, (_, p) => p);
    for (let j = totalPixels - 1; j > 0; j--) {
      const k = (((j * 2654435761) + (i * 2246822519)) >>> 0) % (j + 1);
      const tmp = order[j]; order[j] = order[k]; order[k] = tmp;
    }

    const bitmap = new Uint8Array(bufSize);
    for (let f = 0; f < fillCount; f++) {
      const off = order[f] * 4;
      bitmap[off] = bitmap[off + 1] = bitmap[off + 2] = bitmap[off + 3] = 255;
    }

    const ptr = chafa._malloc(bufSize);
    chafa.HEAPU8.set(bitmap, ptr);
    chafa._chafa_symbol_map_add_glyph(symbolMap, codePoint, 0, ptr, GLYPH_W, GLYPH_H, stride);
    chafa._free(ptr);
  }
}

// Build ANSI output directly from canvas cells — only fg colors on black bg.
// Bypasses chafa's ANSI builder entirely to avoid bg color issues.
function buildMatrixAnsi(termCols, termRows, colors) {
  let out = '\x1b[48;2;0;0;0m';
  const fgPtr = chafa._malloc(4);
  const bgPtr = chafa._malloc(4);
  let lastFg = -1;

  for (let y = 0; y < termRows; y++) {
    for (let x = 0; x < termCols; x++) {
      const ch = chafa._chafa_canvas_get_char_at(canvas, x, y);
      chafa._chafa_canvas_get_colors_at(canvas, x, y, fgPtr, bgPtr);
      // get_colors_at always returns packed RGB regardless of canvas mode
      const fg = chafa.HEAPU8[fgPtr] | (chafa.HEAPU8[fgPtr + 1] << 8) | (chafa.HEAPU8[fgPtr + 2] << 16) | (chafa.HEAPU8[fgPtr + 3] << 24);

      if (fg !== lastFg) {
        const r = (fg >> 16) & 0xFF;
        const g = (fg >> 8) & 0xFF;
        const b = fg & 0xFF;
        out += `\x1b[38;2;${r};${g};${b}m`;
        lastFg = fg;
      }
      out += String.fromCodePoint(ch);
    }
    out += '\x1b[0m\x1b[K';
    if (y < termRows - 1) out += '\n\x1b[48;2;0;0;0m';
    lastFg = -1;
  }

  chafa._free(fgPtr);
  chafa._free(bgPtr);
  return out;
}

function applyGreenScale(rgbaData) {
  const result = new Uint8ClampedArray(rgbaData.length);
  for (let i = 0; i < rgbaData.length; i += 4) {
    const lum = (0.299 * rgbaData[i] + 0.587 * rgbaData[i + 1] + 0.114 * rgbaData[i + 2]) | 0;
    result[i]     = 0;
    result[i + 1] = lum;
    result[i + 2] = 0;
    result[i + 3] = rgbaData[i + 3];
  }
  return result;
}

// Nearest-neighbor upscale + letterbox into the exact output pixel box, so
// neither chafa nor the terminal smooths the image (both scale bilinearly).
// Output pixel count is capped via the effective cell size handed to chafa —
// its emission size is geometry × cell px, and the terminal stretches the
// image to the same cell placement regardless of its pixel dimensions.
const MAX_OUT_PIXELS = 1_500_000;
// Beyond 3x linear upscale, extra transmitted pixels are visually
// indistinguishable but the base64 payload (and framerate cost) keeps
// growing — bound output by the game's native resolution, not window size.
const MAX_NATIVE_UPSCALE = 3;
let scaleOut = null;
let scaleXMap = null;
let scaleKey = '';

// Effective cell size for a given grid, shrunk to respect the pixel budget
function effectiveCellSize(termCols, termRows, srcW, srcH) {
  const budget = Math.min(MAX_OUT_PIXELS, srcW * srcH * MAX_NATIVE_UPSCALE * MAX_NATIVE_UPSCALE);
  const outW = termCols * cellW;
  const outH = termRows * cellH;
  if (outW * outH <= budget) return { w: cellW, h: cellH };
  const f = Math.sqrt(budget / (outW * outH));
  return { w: Math.max(1, Math.floor(cellW * f)), h: Math.max(1, Math.floor(cellH * f)) };
}

function prescale(rgbaData, width, height, outW, outH, aspect, sharp) {
  let drawW, drawH;
  if (sharp) {
    // Square pixels at the largest integer factor that fits
    const k = Math.max(1, Math.floor(Math.min(outW / width, outH / height)));
    drawW = width * k;
    drawH = height * k;
  } else if (outW / outH > aspect) {
    drawH = outH;
    drawW = Math.round(outH * aspect);
  } else {
    drawW = outW;
    drawH = Math.round(outW / aspect);
  }
  drawW = Math.min(drawW, outW);
  drawH = Math.min(drawH, outH);

  const key = `${width}x${height}:${outW}x${outH}:${drawW}x${drawH}`;
  if (scaleKey !== key) {
    scaleOut = new Uint8ClampedArray(outW * outH * 4);
    scaleXMap = new Uint32Array(drawW);
    for (let x = 0; x < drawW; x++) scaleXMap[x] = (x * width / drawW) | 0;
    scaleKey = key;
  }

  const src32 = new Uint32Array(rgbaData.buffer, rgbaData.byteOffset, width * height);
  const out32 = new Uint32Array(scaleOut.buffer);
  out32.fill(0xFF000000); // opaque black letterbox

  const x0 = (outW - drawW) >> 1;
  const y0 = (outH - drawH) >> 1;
  for (let y = 0; y < drawH; y++) {
    const srcRow = ((y * height / drawH) | 0) * width;
    const dstRow = (y0 + y) * outW + x0;
    for (let x = 0; x < drawW; x++) {
      out32[dstRow + x] = src32[srcRow + scaleXMap[x]];
    }
  }

  return { data: scaleOut, width: outW, height: outH };
}

// CRT effect applied in-place to the upscaled output buffer (so scanlines and
// the phosphor mask sit at display resolution, not the emulator's native res).
// Darkens alternate rows (scanlines), tints column triads (aperture mask), and
// boosts brightness to compensate for the darkening.
const CRT_BOOST = 1.18;
const CRT_MASK = 0.86;
const CRT_SCAN = 0.6;
function applyCrt(rgba, w, h) {
  for (let y = 0; y < h; y++) {
    const scan = (y & 1) ? CRT_SCAN : 1;
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      let r = rgba[o] * CRT_BOOST, g = rgba[o + 1] * CRT_BOOST, b = rgba[o + 2] * CRT_BOOST;
      const m = x % 3; // phosphor triad: keep one channel bright per column
      if (m === 0) { g *= CRT_MASK; b *= CRT_MASK; }
      else if (m === 1) { r *= CRT_MASK; b *= CRT_MASK; }
      else { r *= CRT_MASK; g *= CRT_MASK; }
      if (scan !== 1) { r *= scan; g *= scan; b *= scan; }
      rgba[o] = r; rgba[o + 1] = g; rgba[o + 2] = b; // Uint8ClampedArray clamps
    }
  }
}

function applyContrast(rgbaData, contrast) {
  if (contrast === 1.0) return rgbaData;

  const result = new Uint8ClampedArray(rgbaData.length);
  for (let i = 0; i < rgbaData.length; i += 4) {
    result[i]     = Math.min(255, Math.max(0, ((rgbaData[i] - 128) * contrast) + 128));
    result[i + 1] = Math.min(255, Math.max(0, ((rgbaData[i + 1] - 128) * contrast) + 128));
    result[i + 2] = Math.min(255, Math.max(0, ((rgbaData[i + 2] - 128) * contrast) + 128));
    result[i + 3] = rgbaData[i + 3];
  }
  return result;
}

function setupSymbolMap(symbols) {
  if (symbolMap) {
    chafa._chafa_symbol_map_unref(symbolMap);
  }
  symbolMap = chafa._chafa_symbol_map_new();

  if (symbols === 'matrix') {
    // Register code point ranges, then provide glyph bitmaps
    chafa._chafa_symbol_map_add_by_range(symbolMap, 0x0020, 0x0020); // space
    chafa._chafa_symbol_map_add_by_range(symbolMap, 0xFF66, 0xFF9D); // half-width katakana
    chafa._chafa_symbol_map_add_by_range(symbolMap, 0x0030, 0x0039); // digits
    chafa._chafa_symbol_map_add_by_range(symbolMap, 0x2588, 0x2588); // solid block █
    addMatrixGlyphs();
  } else {
    const tags = SYMBOL_SETS[symbols] || SYMBOL_SETS.block;
    chafa._chafa_symbol_map_add_by_tags(symbolMap, tags);
  }
}

function setupCanvas(termCols, termRows, symbols, colors, fgOnly, dither, effCellW = cellW, effCellH = cellH) {
  const settingsChanged = symbols !== lastSymbols || colors !== lastColors ||
                          fgOnly !== lastFgOnly || dither !== lastDither ||
                          pixelMode !== lastPixelMode ||
                          effCellW !== lastCellW || effCellH !== lastCellH;
  const sizeChanged = termCols !== lastWidth || termRows !== lastHeight;

  if (!settingsChanged && !sizeChanged && canvas) {
    return; // No changes needed
  }

  const isPixelMode = pixelMode !== CHAFA_PIXEL_MODE_SYMBOLS;

  // Rebuild symbol map if symbols changed (not used in pixel modes)
  if (!isPixelMode && symbols !== lastSymbols) {
    setupSymbolMap(symbols);
  }

  // Rebuild canvas config
  if (canvasConfig) {
    chafa._chafa_canvas_config_unref(canvasConfig);
  }
  if (canvas) {
    chafa._chafa_canvas_unref(canvas);
    canvas = 0;
  }

  const canvasMode = COLOR_MODES[colors] || CHAFA_CANVAS_MODE_TRUECOLOR;

  canvasConfig = chafa._chafa_canvas_config_new();
  chafa._chafa_canvas_config_set_geometry(canvasConfig, termCols, termRows);
  chafa._chafa_canvas_config_set_cell_geometry(canvasConfig, effCellW, effCellH);
  chafa._chafa_canvas_config_set_pixel_mode(canvasConfig, pixelMode);
  chafa._chafa_canvas_config_set_optimizations(canvasConfig, CHAFA_OPTIMIZATION_ALL);

  if (isPixelMode) {
    // Pixel modes ignore symbols/colors; truecolor mode avoids quantization
    chafa._chafa_canvas_config_set_canvas_mode(canvasConfig, CHAFA_CANVAS_MODE_TRUECOLOR);
    // tmux/screen need escape sequences wrapped in passthrough
    if (chafa._chafa_term_info_get_is_pixel_passthrough_needed(termInfo, pixelMode)) {
      chafa._chafa_canvas_config_set_passthrough(canvasConfig, chafa._chafa_term_info_get_passthrough_type(termInfo));
    }
  } else {
    chafa._chafa_canvas_config_set_canvas_mode(canvasConfig, canvasMode);
    chafa._chafa_canvas_config_set_symbol_map(canvasConfig, symbolMap);
    // Max quality: the worker is off the main thread, cycles are cheap here
    chafa._chafa_canvas_config_set_work_factor(canvasConfig, 1.0);
    if (canvasMode !== CHAFA_CANVAS_MODE_TRUECOLOR) {
      // Perceptual color space picks better palette matches when quantizing
      chafa._chafa_canvas_config_set_color_space(canvasConfig, CHAFA_COLOR_SPACE_DIN99D);
    }
    if (canvasMode === CHAFA_CANVAS_MODE_INDEXED_16 || canvasMode === CHAFA_CANVAS_MODE_FGBG) {
      chafa._chafa_canvas_config_set_preprocessing_enabled(canvasConfig, 1);
    }
    if (fgOnly) {
      chafa._chafa_canvas_config_set_fg_only_enabled(canvasConfig, 1);
    }
    if (dither) {
      chafa._chafa_canvas_config_set_dither_mode(canvasConfig, CHAFA_DITHER_MODE_DIFFUSION);
    }
  }

  canvas = chafa._chafa_canvas_new(canvasConfig);

  lastSymbols = symbols;
  lastColors = colors;
  lastFgOnly = fgOnly;
  lastDither = dither;
  lastPixelMode = pixelMode;
  lastCellW = effCellW;
  lastCellH = effCellH;
  lastWidth = termCols;
  lastHeight = termRows;
}

async function initChafa() {
  const chafaModule = await import('@monteslu/chafa-wasm');
  chafa = chafaModule.default || chafaModule;
  if (typeof chafa === 'function') {
    chafa = await chafa();
  }
  parentPort.postMessage({ type: 'ready' });
}

function renderFrame(rgbaData, width, height, termCols, termRows, contrast, symbols, colors, fgOnly, dither, aspect, sharp, crt) {
  if (!chafa) return null;

  const isPixelMode = pixelMode !== CHAFA_PIXEL_MODE_SYMBOLS;

  if (contrast && contrast !== 1.0) {
    rgbaData = applyContrast(rgbaData, contrast);
  }

  if (!isPixelMode && symbols === 'matrix') {
    rgbaData = applyGreenScale(rgbaData);
  }

  if (isPixelMode) {
    const eff = effectiveCellSize(termCols, termRows, width, height);
    const scaled = prescale(rgbaData, width, height, termCols * eff.w, termRows * eff.h, aspect || width / height, sharp);
    rgbaData = scaled.data;
    width = scaled.width;
    height = scaled.height;
    if (crt) applyCrt(rgbaData, width, height); // scanlines at display resolution
    setupCanvas(termCols, termRows, symbols, colors, fgOnly, dither, eff.w, eff.h);
  } else {
    setupCanvas(termCols, termRows, symbols, colors, fgOnly, dither);
  }

  const dataPtr = chafa._malloc(rgbaData.length);
  chafa.HEAPU8.set(rgbaData, dataPtr);
  chafa._chafa_canvas_set_contents_rgba8(canvas, dataPtr, width, height, width * 4);
  chafa._free(dataPtr);

  if (isPixelMode) {
    // Pixel modes emit terminal graphics sequences (kitty/sixel/iterm) —
    // multi-MB payloads, so return raw bytes instead of decoding to a JS string
    const gsPtr = chafa._chafa_canvas_print(canvas, termInfo);
    if (!gsPtr) return null;
    const strPtr = chafa.getValue(gsPtr, 'i32');
    const len = chafa.getValue(gsPtr + 4, 'i32');
    const bytes = new Uint8Array(len);
    bytes.set(chafa.HEAPU8.subarray(strPtr, strPtr + len));
    const stolen = chafa._g_string_free_and_steal(gsPtr);
    chafa._free(stolen);
    return bytes;
  }

  if (symbols === 'matrix') {
    return buildMatrixAnsi(termCols, termRows, colors);
  }

  const gsPtr = chafa._chafa_canvas_build_ansi(canvas);
  if (!gsPtr) return null;

  const strPtr = chafa._g_string_free_and_steal(gsPtr);
  const ansi = chafa.UTF8ToString(strPtr);
  chafa._free(strPtr);

  return ansi;
}

parentPort.on('message', (msg) => {
  if (msg.type === 'configure') {
    configure(msg.pixelMode || 'auto', msg.envSnapshot || {}, msg.cellW, msg.cellH);
  } else if (msg.type === 'render') {
    const result = renderFrame(
      new Uint8ClampedArray(msg.rgbaData),
      msg.width,
      msg.height,
      msg.termCols,
      msg.termRows,
      msg.contrast || 1.0,
      msg.symbols || 'block',
      msg.colors || 'true',
      msg.fgOnly || false,
      msg.dither || false,
      msg.aspect || 0,
      msg.sharp || false,
      msg.crt || false
    );
    if (result instanceof Uint8Array) {
      parentPort.postMessage({ type: 'frame', payload: result.buffer }, [result.buffer]);
    } else if (result) {
      parentPort.postMessage({ type: 'frame', ansi: result });
    }
  }
});

initChafa().catch(err => {
  parentPort.postMessage({ type: 'error', message: err.message, stack: err.stack });
});
