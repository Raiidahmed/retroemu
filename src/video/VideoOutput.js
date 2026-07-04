import { Worker } from 'worker_threads';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import {
  RETRO_PIXEL_FORMAT_0RGB1555,
  RETRO_PIXEL_FORMAT_XRGB8888,
  RETRO_PIXEL_FORMAT_RGB565,
} from '../constants/libretro.js';
import { SDLRenderer } from './SDLRenderer.js';
import { FontOverlay } from '../ui/Overlay.js';

// Pre-computed lookup tables for RGB565 → RGB8 conversion
const RGB5_TO_8 = new Uint8Array(32);
const RGB6_TO_8 = new Uint8Array(64);
for (let i = 0; i < 32; i++) RGB5_TO_8[i] = (i * 255 / 31 + 0.5) | 0;
for (let i = 0; i < 64; i++) RGB6_TO_8[i] = (i * 255 / 63 + 0.5) | 0;

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const KITTY_DELETE_ALL = '\x1b_Ga=d,d=A\x1b\\';

// CRT-TV bezel thickness in terminal cells (when the border is on). The screen
// sits inside a heavy "plastic casing" (top/bottom/sides) with a light inner
// glass frame; the bottom carries an extra control-panel row (power LED, dials,
// speaker grille). x = columns per side, top/bottom = rows above/below the game.
const BEZEL = { x: 2, top: 2, bottom: 3 };
// Keep at least this many game rows when the controls table is tall, so a short
// terminal shrinks the game rather than the table overflowing off-screen.
const MIN_GAME_ROWS = 6;

export class VideoOutput {
  constructor(options = {}) {
    this.worker = null;
    this.workerReady = false;
    this.frameCount = 0;
    this.renderEveryN = 2; // Render every Nth frame to terminal
    this.frameSkipExplicit = false; // true when set via --frame-skip
    this.baseRenderEveryN = 2; // governor floor (per-mode default)
    this.govFrames = 0; // core frames since last governor adjustment
    this.govMisses = 0; // due frames dropped because worker/stdout was busy
    this.rgbaBuffer = null;
    this.pendingFrame = false;
    this.stdoutBusy = false; // stdout buffer full — skip frames until drain
    this.displayAspectRatio = 4 / 3; // Default to 4:3, can be set by core
    this.contrast = 1.0; // 1.0 = no change, >1 = more contrast

    // Pixel-image output (kitty/sixel/iterm graphics protocols)
    this.requestedPixelMode = options.pixelMode || 'auto';
    this.resolvedPixelMode = 'symbols'; // set by worker after terminal detection
    this.cellW = options.cellW || 0; // terminal cell size in px (0 = unknown)
    this.cellH = options.cellH || 0;
    this.sharp = !!options.sharp; // integer-factor square-pixel scaling
    this.maxCols = options.maxCols || 0; // cap game area in cells (0 = no cap)
    this.maxRows = options.maxRows || 0;
    this.inline = !!options.inline; // normal buffer, game anchored at bottom
    this.inlineReserved = false; // bottom rows scrolled into place yet?
    this.showControls = options.showControls !== false; // controls legend on?
    this.controlsLegend = null; // lines from live bindings (null = built-in)
    this.fontOverlay = new FontOverlay(); // VCR-font blitter (image modes)
    this.channelOverlay = null; // { text, ttl } transient channel indicator
    this.suspended = false; // pause output while a menu is drawn over the screen
    this.border = options.border !== false; // draw a CRT bezel around the game
    this.title = 'retroemu'; // shown in the top border
    this.crt = !!options.crt; // CRT shader (scanlines/mask) in pixel modes
    this.needsClear = false; // terminal resized — erase stale output first
    this.prevGameTop = 0;
    this._onResize = null;
    this.lastPayloadBytes = 0;
    this.logger = options.logger || null; // errors go here instead of stdout/stderr
    this._toast = null; // transient on-screen message { text, until }

    // Video output mode: 'terminal' | 'sdl' | 'both'
    this.mode = options.video || 'terminal';
    this.sdlScale = options.scale || 2;
    this.sdlRenderer = null;

    // Callback for frame capture (future vibe-eyes integration)
    this.onFrameCallback = options.onFrame || null;

    // Render options (3 independent settings)
    this.symbols = 'block';  // block, half, ascii, ascii+block, solid, stipple, quad, sextant, octant, braille
    this.colors = 'true';    // true, 256, 16, 2
    this.fgOnly = false;     // foreground color only
    this.dither = false;     // Floyd-Steinberg dithering

    // FPS tracking
    this.lastFrameTime = 0;
    this.displayFps = 0;
    this.fpsSmoothing = 0.9; // Smoothing factor for FPS display
  }

  async init() {
    // Initialize SDL window EARLY if SDL mode is enabled. This MUST happen
    // before gamepad-node accesses sdl.controller, or window events break.
    // If the window can't be created (no display, e.g. over SSH), fall back to
    // terminal rendering instead of crashing.
    if (this.mode === 'sdl' || this.mode === 'both') {
      try {
        this.sdlRenderer = new SDLRenderer({ title: 'retroemu', scale: this.sdlScale });
        this.sdlRenderer.init(256, 224); // adapts to real size on first frame
      } catch (err) {
        this._logError(`SDL window unavailable (${err.message}); using terminal output.`);
        this.sdlRenderer = null;
        this.mode = 'terminal';
      }
    }

    // Initialize terminal worker if needed (or after SDL fallback)
    if (this.mode === 'terminal' || this.mode === 'both') {
      await this._initTerminalWorker();
      this._onResize = () => {
        this.needsClear = true;
      };
      process.stdout.on('resize', this._onResize);
    }
  }

  async _initTerminalWorker() {
    return new Promise((resolve, reject) => {
      this.worker = new Worker(join(__dirname, 'videoWorker.js'));

      this.worker.on('message', (msg) => {
        if (msg.type === 'ready') {
          this.worker.postMessage({
            type: 'configure',
            pixelMode: this.requestedPixelMode,
            envSnapshot: { ...process.env },
            cellW: this.cellW,
            cellH: this.cellH,
          });
        } else if (msg.type === 'configured') {
          this.resolvedPixelMode = msg.pixelMode;
          // Kitty handles full-rate updates well; other modes keep the
          // conservative default. --frame-skip always wins.
          if (!this.frameSkipExplicit && msg.pixelMode === 'kitty') {
            this.renderEveryN = 1;
          }
          this.baseRenderEveryN = this.renderEveryN;
          this.workerReady = true;
          resolve();
        } else if (msg.type === 'frame') {
          this.pendingFrame = false;
          // While a menu is up we suspend output so an in-flight frame can't
          // clobber it (host is paused, but the worker may have one queued).
          if (this.suspended) return;

          // Calculate display FPS
          const now = performance.now();
          if (this.lastFrameTime > 0) {
            const instantFps = 1000 / (now - this.lastFrameTime);
            this.displayFps = this.displayFps * this.fpsSmoothing + instantFps * (1 - this.fpsSmoothing);
          }
          this.lastFrameTime = now;

          this._writeFrame(msg);
        } else if (msg.type === 'error') {
          if (!this.workerReady) {
            reject(new Error(msg.message));
          } else {
            this._logError(`Video worker error: ${msg.stack || msg.message}`);
          }
        }
      });

      this.worker.on('error', (err) => {
        if (!this.workerReady) {
          reject(err);
        } else {
          this._logError(`Video worker error: ${err.stack || err.message}`);
        }
      });
    });
  }

  _writeFrame(msg) {
    const totalRows = process.stdout.rows || 24;
    const bx = this.border ? BEZEL.x : 0;              // side columns
    const bt = this.border ? BEZEL.top : 0;           // rows above the game
    const bb = this.border ? BEZEL.bottom : 0;        // rows below the game
    const cols = this.termCols, rows = this.termRows; // game image cell size
    const boxW = cols + 2 * bx;                        // width incl. bezel
    const labels = this.border && this.showControls ? this._labelLines(boxW) : [];
    const blockH = rows + bt + bb + labels.length;    // game + bezel + labels

    // Vertical placement. Inline anchors the block just above the status line
    // at the bottom of the viewport; fullscreen draws from the top.
    let boxTop = 1;
    if (this.inline) {
      if (!this.inlineReserved) {
        process.stdout.write('\n'.repeat(blockH + 1)); // room + status row
        this.inlineReserved = true;
      }
      boxTop = Math.max(1, totalRows - blockH);
    }
    const left = 1;
    const imgTop = boxTop + bt;
    const imgLeft = left + bx;

    // After a resize, erase from the highest row the block has occupied down.
    let clearSeq = '';
    if (this.needsClear) {
      clearSeq = this.inline
        ? `\x1b[${Math.min(this.prevGameTop || boxTop, boxTop)};1H\x1b[0J`
        : '\x1b[2J';
      this.needsClear = false;
    }
    this.prevGameTop = boxTop;

    // Border box (top with title, side rails, bottom) + labels around the image.
    const chrome = this._chromeSeq(boxTop, left, cols, rows, boxW, labels);

    const fps = this.displayFps > 0 ? this.displayFps.toFixed(0) : '--';
    const isPixel = this.resolvedPixelMode !== 'symbols';
    let detail = isPixel
      ? `${this.resolvedPixelMode} ${(this.lastPayloadBytes / 1024).toFixed(0)}KB`
      : `${this.symbols} ${this.colors}${this.fgOnly ? ' fg' : ''}`;
    if (this.channelOverlay && !this._realPixels()) {
      detail = `${this.channelOverlay.text} · ${detail}`;
    }
    // A transient toast (e.g. an error) takes over the status line while active.
    let statusLine;
    if (this._toast && Date.now() < this._toast.until) {
      statusLine = `\x1b[${totalRows};1H\x1b[0m\x1b[1;33m ⚠ ${this._toast.text}\x1b[K\x1b[0m`;
    } else {
      if (this._toast) this._toast = null;
      statusLine = `\x1b[${totalRows};1H\x1b[0m\x1b[36m ${this.nativeWidth}x${this.nativeHeight} -> ${cols}x${rows} | ${fps}fps | ${detail}\x1b[K\x1b[0m`;
    }

    // Synchronized update (?2026) makes the erase+redraw atomic. Kitty images
    // must be deleted each frame or the terminal accumulates them.
    let out;
    if (msg.payload) {
      this.lastPayloadBytes = msg.payload.byteLength;
      const del = this.resolvedPixelMode === 'kitty' ? KITTY_DELETE_ALL : '';
      out = Buffer.concat([
        Buffer.from(`\x1b[?2026h${clearSeq}${chrome}${del}\x1b[${imgTop};${imgLeft}H`),
        Buffer.from(msg.payload),
        Buffer.from(`${statusLine}\x1b[?2026l`),
      ]);
    } else {
      // Character-art: reposition each row so it sits inside the border
      const inset = msg.ansi.split('\n')
        .map((row, i) => `\x1b[${imgTop + i};${imgLeft}H${row}`).join('');
      out = `\x1b[?2026h${clearSeq}${chrome}${inset}${statusLine}\x1b[?2026l`;
    }

    if (!process.stdout.write(out)) {
      this.stdoutBusy = true;
      process.stdout.once('drain', () => {
        this.stdoutBusy = false;
      });
    }
  }

  // Controls, laid out as a compact horizontal row (or two) below the game,
  // wrapped to `width`. Segments come from setControlsLegend() (built from live
  // bindings) with a built-in fallback.
  // How many controls-table rows we can show under the game. Capped so the game
  // keeps at least MIN_GAME_ROWS on short terminals (table truncates from the
  // bottom rather than pushing the game off-screen).
  _labelRowCount() {
    if (!(this.border && this.showControls) || !this.controlsLegend) return 0;
    const avail = (process.stdout.rows || 24) - 1 - (BEZEL.top + BEZEL.bottom) - MIN_GAME_ROWS;
    return Math.max(0, Math.min(this.controlsLegend.length, avail));
  }

  // The controls-table lines to draw (pre-formatted by the caller), truncated to
  // the terminal width. Centering is applied when drawn (see _chromeSeq).
  _labelLines() {
    const n = this._labelRowCount();
    if (!n) return [];
    const w = process.stdout.columns || 80;
    return this.controlsLegend.slice(0, n).map((l) => String(l).slice(0, w));
  }

  // CRT-TV bezel + the label rows, as an escape string. Draws a heavy "plastic
  // casing" (┏━┓ ┃ ┗━┛) with a title nameplate on top, a light inner "glass"
  // frame (╭─╮ │ ╰─╯) so the screen looks recessed, and a control panel along
  // the bottom (power LED, tuning dials, speaker grille).
  _chromeSeq(boxTop, left, cols, rows, boxW, labels) {
    if (!this.border) return '';
    const { top: bt, bottom: bb } = BEZEL;
    const GRAY = '\x1b[38;5;244m';   // plastic casing
    const DARK = '\x1b[38;5;238m';   // inner glass frame (dimmer)
    const RST = '\x1b[0m';
    const imgTop = boxTop + bt;
    const R = (ch, n) => ch.repeat(Math.max(0, n));

    // Row 0: heavy casing top with a title nameplate (┏━━┫ Title ┣━━┓).
    const title = ` ${this.title} `.slice(0, Math.max(0, boxW - 6));
    const trail = Math.max(0, boxW - 6 - title.length);
    let s = `\x1b[${boxTop};${left}H${GRAY}┏━━┫\x1b[1;36m${title}${RST}${GRAY}┣${R('━', trail)}┓${RST}`;
    // Row 1: light inner glass frame — top edge.
    s += `\x1b[${boxTop + 1};${left}H${GRAY}┃${DARK}╭${R('─', boxW - 4)}╮${GRAY}┃${RST}`;
    // Game rows: heavy outer wall + light inner rail on each side.
    for (let r = 0; r < rows; r++) {
      s += `\x1b[${imgTop + r};${left}H${GRAY}┃${DARK}│${RST}`;
      s += `\x1b[${imgTop + r};${left + boxW - 2}H${DARK}│${GRAY}┃${RST}`;
    }
    // Light inner glass frame — bottom edge.
    s += `\x1b[${imgTop + rows};${left}H${GRAY}┃${DARK}╰${R('─', boxW - 4)}╯${GRAY}┃${RST}`;
    // Control panel: power LED + dials + speaker grille.
    s += `\x1b[${imgTop + rows + 1};${left}H${GRAY}┃${this._panelInterior(boxW - 2)}${GRAY}┃${RST}`;
    // Heavy casing base.
    s += `\x1b[${imgTop + rows + 2};${left}H${GRAY}┗${R('━', boxW - 2)}┛${RST}`;
    // Control labels: a table block, centered under the screen.
    if (labels.length) {
      const tableW = Math.max(...labels.map((l) => l.length));
      const cols = process.stdout.columns || 80;
      const boxCenter = left + Math.floor(boxW / 2);
      const tstart = Math.max(1, Math.min(boxCenter - Math.floor(tableW / 2), Math.max(1, cols - tableW + 1)));
      labels.forEach((line, i) => {
        const y = imgTop + rows + bb + i;
        s += `\x1b[${y};1H\x1b[2K\x1b[${y};${tstart}H${RST}\x1b[90m${line}${RST}`;
      });
    }
    return s;
  }

  // Interior of the control-panel row, exactly `W` visible cells wide. Kept
  // width-exact (SGR codes are zero-width) so the casing wall lands correctly.
  _panelInterior(W) {
    if (W < 4) return ' '.repeat(Math.max(0, W));
    const seg = [];
    let vis = 0;
    const add = (text, color) => { seg.push(color ? `${color}${text}` : text); vis += text.length; };
    if (W >= 20) {
      add(' ');
      add('◉', '\x1b[1;31m');               // power LED (red standby glow)
      add(' PWR', '\x1b[38;5;244m');
      add('   ◌ ◌ ◌', '\x1b[38;5;244m');    // tuning / volume dials
      add(' ');
      add('▬'.repeat(Math.max(0, W - vis - 2)), '\x1b[38;5;240m'); // speaker grille
    } else {
      add(' ');
      add('◉', '\x1b[1;31m');
      add(' ');
      add('▬'.repeat(Math.max(0, W - vis - 1)), '\x1b[38;5;240m');
    }
    if (vis < W) add(' '.repeat(W - vis));  // right pad to the wall
    return seg.join('') + '\x1b[0m';
  }

  // Animated TV static, shown while a channel switch loads the next game. The
  // bezel stays (with the incoming game's title); the control labels are blanked
  // during the transition so nothing flashes. Call stopStatic() when done.
  startStatic() {
    if (!(this.mode === 'terminal' || this.mode === 'both')) return;
    if (this._staticTimer) return;
    this._renderStatic();
    this._staticTimer = setInterval(() => this._renderStatic(), 60);
  }

  stopStatic() {
    if (this._staticTimer) {
      clearInterval(this._staticTimer);
      this._staticTimer = null;
    }
  }

  _renderStatic() {
    const totalRows = process.stdout.rows || 24;
    const bx = this.border ? BEZEL.x : 0;
    const bt = this.border ? BEZEL.top : 0;
    const bb = this.border ? BEZEL.bottom : 0;
    const cols = this.termCols || 40, rows = this.termRows || 16;
    const boxW = cols + 2 * bx;
    // Keep the same bezel + control labels the game shows (only the game area
    // becomes static), so nothing shifts or disappears during the switch.
    const labels = (this.border && this.showControls) ? this._labelLines(boxW) : [];
    const blockH = rows + bt + bb + labels.length;
    const boxTop = this.inline ? Math.max(1, totalRows - blockH) : 1;
    const left = 1, imgTop = boxTop + bt, imgLeft = left + bx;
    const shades = ' ░▒▓█▓▒'; // weighted toward mid-gray noise

    let out = `\x1b[?2026h${KITTY_DELETE_ALL}`;
    out += this._chromeSeq(boxTop, left, cols, rows, boxW, labels);
    for (let r = 0; r < rows; r++) {
      let line = `\x1b[${imgTop + r};${imgLeft}H`;
      for (let c = 0; c < cols; c++) {
        const v = 50 + (Math.random() * 205 | 0); // gray 50–255
        line += `\x1b[38;2;${v};${v};${v}m${shades[(Math.random() * shades.length) | 0]}`;
      }
      out += line;
    }
    out += '\x1b[0m\x1b[?2026l';
    try { process.stdout.write(out); } catch { /* stdout may be closing */ }
  }

  setControlsLegend(segments) {
    this.controlsLegend = segments && segments.length ? segments : null;
  }

  setTitle(name) {
    this.title = name || 'retroemu';
  }

  setBorder(on) {
    this.border = !!on;
  }

  setCrt(on) {
    this.crt = !!on;
  }

  // Log an error to the file logger if wired, else fall back to stderr (which,
  // while rendering, is itself captured to the log — so the frame is safe).
  _logError(msg) {
    if (this.logger) this.logger.error(msg);
    else console.error(msg);
  }

  // Show a brief on-screen message (e.g. an error) in the status line. Rendered
  // on the next frames until it expires; non-blocking, safe over the game.
  showToast(text, ms = 3000) {
    if (!text) return;
    this._toast = { text: String(text).slice(0, 80), until: Date.now() + ms };
  }

  setMaxSize(cols, rows) {
    this.maxCols = cols || 0;
    this.maxRows = rows || 0;
    this.needsClear = true; // relayout next frame
  }

  // True when the active output shows real pixels (SDL window, or terminal
  // pixel-image mode) rather than character art.
  _realPixels() {
    if (this.mode === 'sdl' || this.mode === 'both') return true;
    return this.resolvedPixelMode !== 'symbols';
  }

  // Show a transient channel indicator for ~ttlFrames frames.
  showChannel(number, systemName, ttlFrames = 90) {
    const text = `CH ${String(number).padStart(2, '0')}`;
    this.channelOverlay = { text, ttl: ttlFrames };
  }

  // Suspend/resume terminal output (used while a menu is drawn over the game).
  suspend() { this.suspended = true; }
  resumeOutput() { this.suspended = false; }

  // Ask the next frame to wipe the screen first — used after a menu/browser or
  // when a game starts, so leftover menu text doesn't linger around the frame.
  requestClear() { this.needsClear = true; }

  setShowControls(on) {
    this.showControls = !!on;
  }

  setFrameSkip(n) {
    this.renderEveryN = Math.max(1, n | 0);
    this.frameSkipExplicit = true;
  }

  setAspectRatio(ratio) {
    this.displayAspectRatio = ratio > 0 ? ratio : 4 / 3;
  }

  setContrast(value) {
    this.contrast = Math.max(0.5, Math.min(3.0, value));
  }

  setSymbols(symbols) {
    const validSymbols = ['block', 'half', 'ascii', 'ascii+block', 'solid', 'stipple', 'quad', 'sextant', 'octant', 'braille', 'matrix'];
    this.symbols = validSymbols.includes(symbols) ? symbols : 'block';
  }

  setColors(colors) {
    const validColors = ['true', '256', '16', '2'];
    this.colors = validColors.includes(colors) ? colors : 'true';
  }

  setFgOnly(enabled) {
    this.fgOnly = !!enabled;
  }

  setDither(enabled) {
    this.dither = !!enabled;
  }

  onFrame(wasmModule, dataPtr, width, height, pitch, pixelFormat) {
    this.frameCount++;

    // For SDL-only mode, render every frame for smoothness
    // For terminal modes, use frame skip
    const useTerminal = this.mode === 'terminal' || this.mode === 'both';
    const useSDL = this.mode === 'sdl' || this.mode === 'both';

    // Skip frame check for terminal rendering
    const skipTerminalFrame = useTerminal && (this.frameCount % this.renderEveryN !== 0);
    const terminalBusy = useTerminal && (this.pendingFrame || this.stdoutBusy || !this.workerReady);

    // Frame governor: when the terminal can't keep up (worker or stdout still
    // busy when a frame is due), back off the render rate instead of letting
    // large stalls starve the emulation loop; recover when healthy again.
    if (useTerminal && !this.frameSkipExplicit && this.resolvedPixelMode !== 'symbols') {
      if (!skipTerminalFrame && terminalBusy && this.workerReady) this.govMisses++;
      if (++this.govFrames >= 120) {
        const dueFrames = this.govFrames / this.renderEveryN;
        if (this.govMisses > dueFrames * 0.25 && this.renderEveryN < 6) {
          this.renderEveryN++;
        } else if (this.govMisses === 0 && this.renderEveryN > this.baseRenderEveryN) {
          this.renderEveryN--;
        }
        this.govFrames = 0;
        this.govMisses = 0;
      }
    }

    // If nothing to do this frame, return early
    if (!useSDL && (skipTerminalFrame || terminalBusy)) return;

    // Convert to RGBA on main thread
    const rgbaData = this._convertToRGBA(wasmModule, dataPtr, width, height, pitch, pixelFormat);

    // Channel overlay: in real-pixel modes (SDL or terminal pixel-image) blit
    // the VCR-font number straight into the framebuffer. In symbol mode we
    // can't use the font, so _writeFrame shows a text indicator instead.
    if (this.channelOverlay) {
      this.channelOverlay.ttl--;
      if (this.channelOverlay.ttl <= 0) this.channelOverlay = null;
      else if (this._realPixels() && this.fontOverlay?.available()) {
        const text = this.channelOverlay.text;
        const scale = Math.max(1, Math.round(height / 180)); // ~1x at 224p
        const w = this.fontOverlay.textWidth(text, scale);
        this.fontOverlay.draw(rgbaData, width, height, text, {
          x: width - w - 4, y: 4, scale,
        });
      }
    }

    // SDL rendering (every frame for smoothness)
    if (useSDL && this.sdlRenderer) {
      this.sdlRenderer.render(rgbaData, width, height);
    }

    // Frame callback for external consumers (future vibe-eyes integration)
    if (this.onFrameCallback) {
      this.onFrameCallback(rgbaData, width, height);
    }

    // Terminal rendering (with frame skip)
    if (useTerminal && !skipTerminalFrame && !terminalBusy) {
      // Reserve space for chrome: 1 status row, plus (when bordered) the CRT
      // bezel (top+bottom rows) + up to 2 label rows and the side columns. The
      // game image is sized to what's left, then capped by maxCols/maxRows.
      const chromeRows = this.border ? (BEZEL.top + BEZEL.bottom + this._labelRowCount()) : 0;
      const chromeCols = this.border ? (2 * BEZEL.x) : 0;
      let termCols = (process.stdout.columns || 80) - chromeCols;
      let termRows = (process.stdout.rows || 24) - 1 - chromeRows;
      if (this.maxCols > 0) termCols = Math.min(termCols, this.maxCols);
      if (this.maxRows > 0) termRows = Math.min(termRows, this.maxRows);
      termCols = Math.max(1, termCols);
      termRows = Math.max(1, termRows);

      // Calculate dimensions that preserve display aspect ratio (4:3 for most retro consoles)
      // Terminal chars are ~2:1 (height:width) unless the real cell size is known
      const sourceAspect = this.displayAspectRatio;
      const termCharAspect = this.cellW > 0 && this.cellH > 0 ? this.cellH / this.cellW : 2.0;

      let usedCols, usedRows;
      const rowsNeededForWidth = termCols / (sourceAspect * termCharAspect);

      if (rowsNeededForWidth <= termRows) {
        // Width-constrained: use full width, calculate height
        usedCols = termCols;
        usedRows = Math.floor(rowsNeededForWidth);
      } else {
        // Height-constrained: use full height, calculate width
        usedRows = termRows;
        usedCols = Math.floor(termRows * sourceAspect * termCharAspect);
      }

      // Store for status display
      this.nativeWidth = width;
      this.nativeHeight = height;
      this.termCols = usedCols;
      this.termRows = usedRows;

      this.pendingFrame = true;
      this.worker.postMessage({
        type: 'render',
        rgbaData: rgbaData.buffer,
        width,
        height,
        termCols: usedCols,
        termRows: usedRows,
        contrast: this.contrast,
        symbols: this.symbols,
        colors: this.colors,
        fgOnly: this.fgOnly,
        dither: this.dither,
        aspect: this.displayAspectRatio,
        sharp: this.sharp,
        crt: this.crt
      }, [rgbaData.buffer]);

      this.rgbaBuffer = null; // Need new buffer since we transferred
    }
  }

  _convertToRGBA(wasmModule, dataPtr, width, height, pitch, pixelFormat) {
    const totalPixels = width * height;

    if (!this.rgbaBuffer || this.rgbaBuffer.length !== totalPixels * 4) {
      this.rgbaBuffer = new Uint8ClampedArray(totalPixels * 4);
    }

    const rgba = this.rgbaBuffer;

    switch (pixelFormat) {
      case RETRO_PIXEL_FORMAT_XRGB8888:
        this._convertXRGB8888(wasmModule, dataPtr, width, height, pitch, rgba);
        break;
      case RETRO_PIXEL_FORMAT_RGB565:
        this._convertRGB565(wasmModule, dataPtr, width, height, pitch, rgba);
        break;
      case RETRO_PIXEL_FORMAT_0RGB1555:
        this._convert0RGB1555(wasmModule, dataPtr, width, height, pitch, rgba);
        break;
    }

    return rgba;
  }

  _convertXRGB8888(mod, dataPtr, width, height, pitch, rgba) {
    for (let y = 0; y < height; y++) {
      const srcRowByteOffset = dataPtr + y * pitch;
      const dstRowOffset = y * width * 4;

      for (let x = 0; x < width; x++) {
        const pixel = mod.HEAPU32[(srcRowByteOffset >> 2) + x];
        const dst = dstRowOffset + x * 4;
        rgba[dst]     = (pixel >> 16) & 0xFF;
        rgba[dst + 1] = (pixel >> 8) & 0xFF;
        rgba[dst + 2] = pixel & 0xFF;
        rgba[dst + 3] = 255;
      }
    }
  }

  _convertRGB565(mod, dataPtr, width, height, pitch, rgba) {
    for (let y = 0; y < height; y++) {
      const srcRowByteOffset = dataPtr + y * pitch;
      const dstRowOffset = y * width * 4;

      for (let x = 0; x < width; x++) {
        const pixel = mod.HEAPU16[(srcRowByteOffset >> 1) + x];
        const dst = dstRowOffset + x * 4;
        rgba[dst]     = RGB5_TO_8[(pixel >> 11) & 0x1F];
        rgba[dst + 1] = RGB6_TO_8[(pixel >> 5) & 0x3F];
        rgba[dst + 2] = RGB5_TO_8[pixel & 0x1F];
        rgba[dst + 3] = 255;
      }
    }
  }

  _convert0RGB1555(mod, dataPtr, width, height, pitch, rgba) {
    for (let y = 0; y < height; y++) {
      const srcRowByteOffset = dataPtr + y * pitch;
      const dstRowOffset = y * width * 4;

      for (let x = 0; x < width; x++) {
        const pixel = mod.HEAPU16[(srcRowByteOffset >> 1) + x];
        const dst = dstRowOffset + x * 4;
        rgba[dst]     = RGB5_TO_8[(pixel >> 10) & 0x1F];
        rgba[dst + 1] = RGB5_TO_8[(pixel >> 5) & 0x1F];
        rgba[dst + 2] = RGB5_TO_8[pixel & 0x1F];
        rgba[dst + 3] = 255;
      }
    }
  }

  getSDLWindow() {
    return this.sdlRenderer?.getWindow() || null;
  }

  getSDL() {
    return this.sdlRenderer ? this.sdlRenderer.sdl : null;
  }

  destroy() {
    if (this._onResize) {
      process.stdout.removeListener('resize', this._onResize);
      this._onResize = null;
    }
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    this.workerReady = false;

    if (this.sdlRenderer) {
      this.sdlRenderer.destroy();
      this.sdlRenderer = null;
    }
  }
}
