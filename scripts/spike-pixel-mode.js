#!/usr/bin/env node
// Phase 0 spike: validate chafa-wasm pixel modes (kitty/sixel/iterm2).
// Throwaway — not part of the emulator. Usage:
//   node scripts/spike-pixel-mode.js [--mode auto|kitty|sixel|iterm|symbols] [--frames N] [--cell WxH] [--no-loop]
// Mechanical checks (headless-safe): term detection via envp, canvas_print,
// GString byte extraction, payload size, render timing.
// Visual check (run in a real terminal): animated 256x240 test pattern.

const PIXEL_MODES = { symbols: 0, sixel: 1, kitty: 2, iterm: 3 };
const PIXEL_MODE_NAMES = ['symbols', 'sixel', 'kitty', 'iterm2'];

const args = process.argv.slice(2);
function argVal(name, dflt) {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
}
const modeArg = argVal('--mode', 'auto');
const frames = parseInt(argVal('--frames', '90'), 10);
const cellArg = argVal('--cell', '10x20');
const noLoop = args.includes('--no-loop');
const [cellW, cellH] = cellArg.split('x').map(n => parseInt(n, 10));

const chafaModule = await import('@monteslu/chafa-wasm');
let chafa = chafaModule.default || chafaModule;
if (typeof chafa === 'function') chafa = await chafa();

// --- envp marshaling: NULL-terminated char** of "KEY=VALUE" strings ---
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

function freeEnvp({ envpPtr, strPtrs }) {
  strPtrs.forEach(p => chafa._free(p));
  chafa._free(envpPtr);
}

// --- terminal detection ---
const db = chafa._chafa_term_db_new();
const envp = buildEnvp(process.env);
const termInfo = chafa._chafa_term_db_detect(db, envp.envpPtr);
freeEnvp(envp);

const namePtr = chafa._chafa_term_info_get_name(termInfo);
const termName = namePtr ? chafa.UTF8ToString(namePtr) : '(null)';
const bestPixelMode = chafa._chafa_term_info_get_best_pixel_mode(termInfo);
console.error(`[detect] term_db_detect name=${termName} best_pixel_mode=${PIXEL_MODE_NAMES[bestPixelMode]} (${bestPixelMode})`);
for (const [name, val] of Object.entries(PIXEL_MODES)) {
  const ok = chafa._chafa_term_info_is_pixel_mode_supported(termInfo, val);
  console.error(`[detect]   pixel mode ${name}: supported=${!!ok}`);
}

const pixelMode = modeArg === 'auto' ? bestPixelMode : PIXEL_MODES[modeArg];
if (pixelMode === undefined) {
  console.error(`Unknown --mode ${modeArg}`);
  process.exit(1);
}
console.error(`[config] using pixel mode: ${PIXEL_MODE_NAMES[pixelMode]}`);

// --- canvas setup ---
const SRC_W = 256, SRC_H = 240;
const termCols = Math.min(process.stdout.columns || 80, 80);
const termRows = Math.min((process.stdout.rows || 24) - 2, 22);

const config = chafa._chafa_canvas_config_new();
chafa._chafa_canvas_config_set_geometry(config, termCols, termRows);
chafa._chafa_canvas_config_set_pixel_mode(config, pixelMode);
chafa._chafa_canvas_config_set_cell_geometry(config, cellW, cellH);
if (pixelMode === PIXEL_MODES.symbols) {
  const sm = chafa._chafa_symbol_map_new();
  chafa._chafa_symbol_map_add_by_tags(sm, 0x1 | 0x200); // space + vhalf
  chafa._chafa_canvas_config_set_symbol_map(config, sm);
}
const canvas = chafa._chafa_canvas_new(config);

// --- synthetic animated test pattern (color bars + moving box + gradient) ---
const rgba = new Uint8ClampedArray(SRC_W * SRC_H * 4);
function drawPattern(t) {
  const bars = [[255,255,255],[255,255,0],[0,255,255],[0,255,0],[255,0,255],[255,0,0],[0,0,255],[0,0,0]];
  for (let y = 0; y < SRC_H; y++) {
    for (let x = 0; x < SRC_W; x++) {
      const o = (y * SRC_W + x) * 4;
      if (y < SRC_H * 0.7) {
        const [r, g, b] = bars[Math.floor(x / (SRC_W / 8))];
        rgba[o] = r; rgba[o+1] = g; rgba[o+2] = b;
      } else {
        const v = Math.floor((x / SRC_W) * 255);
        rgba[o] = v; rgba[o+1] = v; rgba[o+2] = v;
      }
      rgba[o+3] = 255;
    }
  }
  // moving box exercises frame-to-frame change
  const bx = Math.floor((SRC_W - 32) * (0.5 + 0.5 * Math.sin(t / 10)));
  const by = Math.floor(SRC_H * 0.75);
  for (let y = by; y < Math.min(by + 24, SRC_H); y++) {
    for (let x = bx; x < bx + 32; x++) {
      const o = (y * SRC_W + x) * 4;
      rgba[o] = 255; rgba[o+1] = 128; rgba[o+2] = 0; rgba[o+3] = 255;
    }
  }
}

const srcPtr = chafa._malloc(rgba.length);

// one warm-up frame for correctness checks
drawPattern(0);
chafa.HEAPU8.set(rgba, srcPtr);
chafa._chafa_canvas_set_contents_rgba8(canvas, srcPtr, SRC_W, SRC_H, SRC_W * 4);
{
  const gsPtr = chafa._chafa_canvas_print(canvas, termInfo);
  if (!gsPtr) {
    console.error('[FAIL] chafa_canvas_print returned NULL');
    process.exit(1);
  }
  const strPtr = chafa.getValue(gsPtr, 'i32');
  const len = chafa.getValue(gsPtr + 4, 'i32');
  const head = chafa.UTF8ToString(strPtr).slice(0, 40).replace(/\x1b/g, 'ESC');
  console.error(`[check] canvas_print ok: gstring len=${len} bytes, starts: ${head}`);
  const stolen = chafa._g_string_free_and_steal(gsPtr);
  chafa._free(stolen);
}

if (noLoop) {
  console.error('[done] mechanical checks passed (--no-loop, skipping render loop)');
  process.exit(0);
}

// --- render loop with the production write protocol ---
const isTTY = process.stdout.isTTY;
if (isTTY) process.stdout.write('\x1b[?1049h\x1b[?25l'); // alt screen, hide cursor

let totalBytes = 0, totalMs = 0, rendered = 0;
let frame = 0;
const KITTY_DELETE = '\x1b_Ga=d,d=A\x1b\\';

function renderOne() {
  const t0 = performance.now();
  drawPattern(frame);
  chafa.HEAPU8.set(rgba, srcPtr);
  chafa._chafa_canvas_set_contents_rgba8(canvas, srcPtr, SRC_W, SRC_H, SRC_W * 4);
  const gsPtr = chafa._chafa_canvas_print(canvas, termInfo);
  const strPtr = chafa.getValue(gsPtr, 'i32');
  const len = chafa.getValue(gsPtr + 4, 'i32');
  const payload = Buffer.from(chafa.HEAPU8.subarray(strPtr, strPtr + len));
  const stolen = chafa._g_string_free_and_steal(gsPtr);
  chafa._free(stolen);
  const ms = performance.now() - t0;

  totalBytes += len; totalMs += ms; rendered++;

  if (isTTY) {
    const del = pixelMode === PIXEL_MODES.kitty ? KITTY_DELETE : '';
    const status = `\x1b[${termRows + 1};1H\x1b[0m frame ${frame + 1}/${frames} | ${(len / 1024).toFixed(0)}KB | ${ms.toFixed(1)}ms render\x1b[K`;
    process.stdout.write(Buffer.concat([
      Buffer.from(`\x1b[?2026h\x1b[H${del}`),
      payload,
      Buffer.from(`${status}\x1b[?2026l`),
    ]));
  }
  frame++;
}

const interval = setInterval(() => {
  renderOne();
  if (frame >= frames) {
    clearInterval(interval);
    if (isTTY) {
      if (pixelMode === PIXEL_MODES.kitty) process.stdout.write(KITTY_DELETE);
      process.stdout.write('\x1b[?1049l\x1b[?25h');
    }
    chafa._free(srcPtr);
    console.error(`[stats] mode=${PIXEL_MODE_NAMES[pixelMode]} frames=${rendered} avgPayload=${(totalBytes / rendered / 1024).toFixed(1)}KB avgRender=${(totalMs / rendered).toFixed(2)}ms (${termCols}x${termRows} cells @ ${cellW}x${cellH}px)`);
    console.error(`[stats] est. throughput at 30fps: ${(totalBytes / rendered * 30 / 1024 / 1024).toFixed(1)} MB/s`);
    process.exit(0);
  }
}, 33);
