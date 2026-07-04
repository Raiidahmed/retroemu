#!/usr/bin/env node

// MUST be first: sets an SDL env hint before @kmamal/sdl loads (below) so the
// process doesn't become a focus-stealing, Dock-icon macOS app.
import '../src/util/macBackground.js';

import { resolve, dirname, basename, extname } from 'path';
import { existsSync } from 'fs';
import { createRequire } from 'module';
import { LibretroHost } from '../src/core/LibretroHost.js';
import { VideoOutput } from '../src/video/VideoOutput.js';
import { AudioBridge } from '../src/audio/AudioBridge.js';
import { InputManager } from '../src/input/InputManager.js';
import { SaveManager } from '../src/core/SaveManager.js';
import { detectSystem, getSupportedExtensions } from '../src/core/SystemDetector.js';
import { loadRom, isZipFile } from '../src/core/RomLoader.js';
import { queryCellSize, probeTerminal } from '../src/video/termCaps.js';
import { Menu, SYSTEM_BUTTONS } from '../src/ui/Menu.js';
import { Settings } from '../src/config/Settings.js';
import { Library } from '../src/core/Library.js';
import { Logger } from '../src/util/Logger.js';

const pkgVersion = createRequire(import.meta.url)('../package.json').version;
const settings = new Settings();
const logger = new Logger();
let cli_graphics = null; // terminal graphics-protocol support (from probe)

// Parse arguments
const args = process.argv.slice(2);
let romPath = null;
let saveDir = null;
let frameSkip = null; // null = per-mode default
let pixelMode = 'auto';
let cellSize = null;
let sharp = false;
let inline = false;
let inlineSet = false;
let crt = null; // null = use saved setting
let maxSize = null;
let contrast = 1.0;
let symbols = 'block';
let colors = 'true';
let fgOnly = false;
let dither = false;
let disableGamepad = false;
let debugInput = false;
let videoMode = null;  // null = use settings default (auto); auto|terminal|sdl|both
let sdlScale = 2;
let logLevel = null;   // null = env/default; error|warn|info|debug
let logFile = null;    // override for the log path

for (let i = 0; i < args.length; i++) {
  if (args[i] === '--save-dir' && args[i + 1]) {
    saveDir = resolve(args[++i]);
  } else if (args[i] === '--frame-skip' && args[i + 1]) {
    frameSkip = parseInt(args[++i], 10);
  } else if (args[i] === '--contrast' && args[i + 1]) {
    contrast = parseFloat(args[++i]);
  } else if (args[i] === '--symbols' && args[i + 1]) {
    symbols = args[++i];
  } else if (args[i] === '--colors' && args[i + 1]) {
    colors = args[++i];
  } else if (args[i] === '--sharp') {
    sharp = true;
  } else if (args[i] === '--crt') {
    crt = true;
  } else if (args[i] === '--no-crt') {
    crt = false;
  } else if (args[i] === '--inline') {
    inline = true;
    inlineSet = true;
  } else if (args[i] === '--max-size' && args[i + 1]) {
    const m = args[++i].match(/^(\d+)x(\d+)$/);
    if (!m) {
      console.error(`Invalid --max-size: expected COLSxROWS, e.g. 45x15`);
      process.exit(1);
    }
    maxSize = { cols: parseInt(m[1], 10), rows: parseInt(m[2], 10) };
  } else if (args[i] === '--fg-only') {
    fgOnly = true;
  } else if (args[i] === '--dither') {
    dither = true;
  } else if (args[i] === '--no-gamepad') {
    disableGamepad = true;
  } else if (args[i] === '--debug-input') {
    debugInput = true;
  } else if (args[i] === '--debug') {
    logLevel = 'debug';
  } else if (args[i] === '--log-level' && args[i + 1]) {
    logLevel = args[++i];
  } else if (args[i] === '--log-file' && args[i + 1]) {
    logFile = resolve(args[++i]);
  } else if (args[i] === '--pixel-mode' && args[i + 1]) {
    const mode = args[++i];
    if (['auto', 'kitty', 'sixel', 'iterm', 'symbols'].includes(mode)) {
      pixelMode = mode;
    } else {
      console.error(`Invalid --pixel-mode: ${mode} (expected auto, kitty, sixel, iterm, or symbols)`);
      process.exit(1);
    }
  } else if (args[i] === '--cell-size' && args[i + 1]) {
    const m = args[++i].match(/^(\d+)x(\d+)$/);
    if (!m) {
      console.error(`Invalid --cell-size: expected WxH in pixels, e.g. 10x20`);
      process.exit(1);
    }
    cellSize = { cellW: parseInt(m[1], 10), cellH: parseInt(m[2], 10) };
  } else if (args[i] === '--video' && args[i + 1]) {
    const mode = args[++i];
    if (['auto', 'terminal', 'sdl', 'both'].includes(mode)) {
      videoMode = mode;
    }
  } else if (args[i] === '--scale' && args[i + 1]) {
    sdlScale = parseInt(args[++i], 10) || 2;
  } else if (args[i] === '--help' || args[i] === '-h') {
    printUsage();
    process.exit(0);
  } else if (!args[i].startsWith('-')) {
    romPath = resolve(args[i]);
  }
}

// Configure the file logger: --log-file overrides the path; level is
// --log-level / --debug, else the RETROEMU_LOG env var, else info.
if (logFile) logger.setFile(logFile);
logger.setLevel(logLevel || process.env.RETROEMU_LOG || 'info');

// A ROM-less start opens the terminal browser menu, which only needs a TTY —
// independent of the video mode used for the game itself.
if (!romPath && !process.stdin.isTTY) {
  printUsage();
  process.exit(1);
}

if (romPath && !existsSync(romPath)) {
  console.error(`File not found: ${romPath}`);
  process.exit(1);
}

// Probe the terminal (cell size + graphics-protocol support) in one raw-mode
// session, before InputManager takes over stdin and before any screen switch.
// Needed to size pixel-image output, drive the 'auto' decision, and inform the
// onboarding recommendation.
if (process.stdin.isTTY && pixelMode !== 'symbols') {
  const probe = await probeTerminal();
  if (!cellSize && probe.cellW && probe.cellH) {
    cellSize = { cellW: probe.cellW, cellH: probe.cellH };
  }
  cli_graphics = probe.graphics;
}

// First-run onboarding — runs before video/input setup so the chosen display
// settings take effect this session. Uses a throwaway keyboard-only input
// manager (the real one, wired to SDL/gamepad, is created afterwards).
if (!settings.get('firstRunComplete') && process.stdin.isTTY) {
  const wizInput = new InputManager({ disableGamepad: true, settings });
  wizInput.applyBindings('default');
  const wizard = new Menu({ inputManager: wizInput, settings, inline: false });
  try {
    await wizard.onboard({ graphics: cli_graphics, sdlOk: process.platform === 'darwin' });
  } catch (err) {
    console.error(`Onboarding error: ${err.message}`);
  } finally {
    wizInput.destroy(); // releases stdin + pops kitty flags before the real one
  }
}

// Resolve display prefs: explicit flag > saved setting > default.
if (videoMode === null) videoMode = settings.get('video.mode', 'auto');
if (!inlineSet) inline = settings.get('video.inline', false);
if (crt === null) crt = settings.get('video.crt', false);
// Game-window size cap: --max-size flag wins; else saved video.maxSize; else
// the 48x16 default. "auto" means no cap (fill the terminal).
if (!maxSize) {
  const ms = settings.get('video.maxSize', '48x16');
  const m = ms && ms !== 'auto' && /^(\d+)x(\d+)$/.exec(ms);
  if (m) maxSize = { cols: parseInt(m[1], 10), rows: parseInt(m[2], 10) };
}

// 'auto': use the terminal (real pixels) if it speaks a graphics protocol;
// otherwise on macOS open the native SDL window; else fall back to character
// art. Forcing --pixel-mode symbols keeps everything in the terminal.
if (videoMode === 'auto') {
  const hasGraphics = cli_graphics && cli_graphics.any;
  if (hasGraphics || pixelMode === 'symbols' || !process.stdout.isTTY) {
    videoMode = 'terminal';
  } else if (process.platform === 'darwin') {
    videoMode = 'sdl';
  } else {
    videoMode = 'terminal';
  }
}

let useTerminal = videoMode === 'terminal' || videoMode === 'both';

// Initialize subsystems
const videoOutput = new VideoOutput({
  video: videoMode,
  scale: sdlScale,
  pixelMode,
  cellW: cellSize?.cellW || 0,
  cellH: cellSize?.cellH || 0,
  sharp,
  maxCols: maxSize?.cols || 0,
  maxRows: maxSize?.rows || 0,
  inline,
  crt,
  logger,
});
await videoOutput.init();
// init() may downgrade sdl→terminal if no display is available
videoMode = videoOutput.mode;
useTerminal = videoMode === 'terminal' || videoMode === 'both';
// Record run context once (both terminal and SDL modes benefit from this in the
// log for diagnosing crashes / worker failures).
logger.info('start', {
  version: pkgVersion,
  node: process.version,
  platform: `${process.platform} ${process.arch}`,
  term: process.env.TERM_PROGRAM || process.env.TERM || '?',
  video: videoMode,
  pixel: videoOutput.resolvedPixelMode || pixelMode,
});
// When rendering into the terminal, redirect all diagnostics (SRAM messages,
// core/library chatter) to the log file so they can't corrupt the frame.
if (useTerminal) {
  logger.capture();
}
if (frameSkip !== null) videoOutput.setFrameSkip(frameSkip);
videoOutput.setContrast(contrast);
videoOutput.setSymbols(symbols);
videoOutput.setColors(colors);
videoOutput.setFgOnly(fgOnly);
videoOutput.setDither(dither);

// NOTE: SDL window must be created (by VideoOutput.init) BEFORE InputManager
// so that gamepad-node's controller init doesn't break window events
const sdlInstance = videoOutput.getSDL();
const inputManager = new InputManager({ disableGamepad, debugInput, sdl: sdlInstance, settings });
inputManager.applyBindings('default');
// Register SDL window for keyboard input when SDL video is active
const sdlWindow = videoOutput.getSDLWindow();
if (sdlWindow) {
  inputManager.setSDLWindow(sdlWindow);
}

const menu = new Menu({ inputManager, settings, inline, maxRows: maxSize?.rows || 0 });
videoOutput.setShowControls(settings.get('showControls', true));

// Current game state (recreated on Switch Game / channel switch)
let host = null;
let channelSwitching = false;
// Dedicated "continue" state slot for auto-save/load (kept separate from the
// manual F5/F7 quicksave slot 0 so channel switching never clobbers it).
const CONTINUE_SLOT = 'auto';

// Channel library: every ROM under the roms root, numbered, for next/prev jumps.
// Rescanned after the setup wizard changes the ROMs folder (romsDir).
let romsRoot = [settings.get('romsDir'), resolve('roms')].find((d) => d && existsSync(d)) || process.cwd();
let library = new Library(romsRoot);
function refreshLibrary() {
  const root = [settings.get('romsDir'), resolve('roms')].find((d) => d && existsSync(d)) || process.cwd();
  if (root !== romsRoot || library.length === 0) {
    romsRoot = root;
    library = new Library(root);
  }
}

// Pretty-print a physical key token for the on-screen legend
const KEY_GLYPH = { up: '↑', down: '↓', left: '←', right: '→', return: 'Enter', shift: 'Shift', space: 'Space', escape: 'ESC', esc: 'ESC' };
function keyLabel(tok) {
  if (!tok) return '—';
  return KEY_GLYPH[tok] || (tok.length === 1 ? tok.toUpperCase() : tok);
}

// Gamepad labels use *positional* names (controller-agnostic), matching the
// built-in W3C mapping. libretro b=South, a=East, y=West, x=North.
const PAD_POS = {
  b: 'South', a: 'East', y: 'West', x: 'North', l: 'L1', r: 'R1', l2: 'L2', r2: 'R2',
  start: 'Start', select: 'Select', up: 'Up', down: 'Down', left: 'Left', right: 'Right',
};
const PAD_BY_INDEX = ['South', 'East', 'West', 'North', 'L1', 'R1', 'L2', 'R2', 'Select', 'Start', 'L3', 'R3', 'Up', 'Down', 'Left', 'Right'];
// Resolve a gamepad token ('b<index>' from remap, or a libretro name from
// hotkeys) to a readable positional label.
function padTokenLabel(tok) {
  if (!tok) return '—';
  const m = /^b(\d+)$/.exec(String(tok));
  if (m) return PAD_BY_INDEX[+m[1]] || `b${m[1]}`;
  return PAD_POS[tok] || String(tok).toUpperCase();
}
// Effective gamepad label for a libretro button: the remapped token if any,
// else the positional default.
function padLabel(btn, gp) {
  return gp && gp[btn] ? padTokenLabel(gp[btn]) : (PAD_POS[btn] || '—');
}

// Build the controls table (Action / Keyboard / Gamepad) shown below the game,
// from the system's live bindings + hotkeys. Rows for buttons the console lacks
// are omitted; columns are aligned so it reads as a table when centered.
function refreshLegend(system) {
  const sys = system || 'default';
  const kb = settings.bindingsFor(sys, 'keyboard');
  const gp = settings.bindingsFor(sys, 'gamepad');
  const hk = settings.get('hotkeys', {});
  const btns = SYSTEM_BUTTONS[sys] || SYSTEM_BUTTONS.default;
  const has = (b) => btns.includes(b);

  const dpadKeys = ['up', 'down', 'left', 'right'].every((d) => kb[d] === d)
    ? '↑↓←→' : ['up', 'down', 'left', 'right'].map((d) => keyLabel(kb[d])).join('');

  const rows = [['Move', dpadKeys, 'D-Pad']];
  if (has('b') && has('a')) rows.push(['B / A', `${keyLabel(kb.b)} / ${keyLabel(kb.a)}`, `${padLabel('b', gp)} / ${padLabel('a', gp)}`]);
  if (has('y') && has('x')) rows.push(['Y / X', `${keyLabel(kb.y)} / ${keyLabel(kb.x)}`, `${padLabel('y', gp)} / ${padLabel('x', gp)}`]);
  if (has('l') && has('r')) rows.push(['L / R', `${keyLabel(kb.l)} / ${keyLabel(kb.r)}`, `${padLabel('l', gp)} / ${padLabel('r', gp)}`]);
  if (has('start') && has('select')) rows.push(['Start/Sel', `${keyLabel(kb.start)} / ${keyLabel(kb.select)}`, `${padLabel('start', gp)} / ${padLabel('select', gp)}`]);
  else if (has('start')) rows.push(['Start', keyLabel(kb.start), padLabel('start', gp)]);
  // Hotkeys (same for every console)
  rows.push(['Channel', `${hk.channelDown || '['} / ${hk.channelUp || ']'}`, `${padTokenLabel(hk.channelDownPad || 'l2')} / ${padTokenLabel(hk.channelUpPad || 'r2')}`]);
  rows.push(['Menu', keyLabel(hk.menu || 'esc'), '—']);
  rows.push(['Save/Load', 'F5 / F7', '—']);
  rows.push(['Reset', 'F1', '—']);
  rows.push(['HUD / CRT', 'F2 / F3', '—']);

  // Align into 3 columns with a header row.
  const header = ['Action', 'Keyboard', 'Gamepad'];
  const aw = Math.max(header[0].length, ...rows.map((r) => r[0].length));
  const kw = Math.max(header[1].length, ...rows.map((r) => r[1].length));
  const pw = Math.max(header[2].length, ...rows.map((r) => r[2].length));
  const fmt = (r) => ` ${r[0].padEnd(aw)}  ${r[1].padEnd(kw)}  ${r[2].padEnd(pw)} `;
  videoOutput.setControlsLegend([fmt(header), ...rows.map(fmt)]);
}
refreshLegend('default');

async function launchGame(path) {
  const romInfo = await loadRom(path); // handles ZIP extraction
  if (romInfo.zipEntry) console.log(`Extracted: ${romInfo.zipEntry}`);

  const system = detectSystem(romInfo.romPath);
  if (!system) {
    throw new Error(`Unsupported ROM extension. Supported: ${getSupportedExtensions().join(', ')}`);
  }
  inputManager.applyBindings(system.system); // per-system control bindings
  refreshLegend(system.system);
  videoOutput.setTitle(`${basename(path, extname(path))} · ${system.systemName}`);
  videoOutput.requestClear(); // wipe any leftover browser/menu text on first frame

  // Default save dir is alongside the original file (ZIP or ROM)
  const gameSaveDir = saveDir || resolve(dirname(path), 'saves');
  host = new LibretroHost({
    videoOutput,
    audioBridge: new AudioBridge(),
    inputManager,
    saveManager: new SaveManager(gameSaveDir),
  });
  await host.loadAndStart(romInfo.romPath, { saveDir: gameSaveDir, romData: romInfo.data });
  romPath = path;
}

// Enter alternate screen buffer, hide cursor (only for terminal modes).
// Inline mode keeps the normal buffer: existing content scrolls into
// scrollback (still reachable while playing) and the last frame stays
// in the terminal after quitting.
if (useTerminal) {
  // Inline mode reserves its bottom rows lazily on the first rendered frame
  // (VideoOutput), once the game's cell size is known
  process.stdout.write(inline ? '\x1b[?25l' : '\x1b[?1049h\x1b[?25l');
}

// Clean shutdown handler
let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;

  // Save a continue-state on quit so a cold restart can offer "Resume".
  if (host && settings.get('saveStates.autoSave', true)) {
    try { await host.saveState(CONTINUE_SLOT); } catch { /* best effort */ }
  }
  if (host) await host.shutdown();

  try {
    inputManager.destroy();
  } catch {
    // Ignore SDL controller cleanup errors
  }

  // Restore terminal (only if we modified it)
  if (useTerminal) {
    if (inline) {
      // Keep the last frame visible; park the prompt below it
      const rows = process.stdout.rows || 24;
      process.stdout.write(`\x1b[${rows};1H\x1b[?25h\n`);
    } else {
      if (videoOutput.resolvedPixelMode === 'kitty') {
        process.stdout.write('\x1b_Ga=d,d=A\x1b\\'); // delete lingering images
      }
      process.stdout.write('\x1b[?1049l\x1b[?25h');
    }
  }
  logger.release(); // restore console so the shell/prompt behaves normally
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('exit', () => {
  // Last line of defense: runs on every exit path, including ones that skip
  // shutdown(). restoreKeyboard() is idempotent — pops the kitty keyboard
  // flags and takes stdin out of raw mode so the shell isn't left broken.
  try {
    inputManager.restoreKeyboard();
  } catch {
    // stdin may already be closed
  }
  if (useTerminal) {
    process.stdout.write(inline ? '\x1b[?25h' : '\x1b[?1049l\x1b[?25h');
  }
  logger.release();
});

// Also restore on fatal errors that would otherwise bypass the handlers above
process.on('uncaughtException', (err) => {
  try { inputManager.restoreKeyboard(); } catch { /* noop */ }
  logger.error('uncaughtException', err && err.stack ? err.stack : String(err));
  logger.release(); // restore terminal + console before printing
  if (useTerminal && !inline) process.stdout.write('\x1b[?1049l\x1b[?25h');
  console.error(`retroemu crashed: ${err && err.message ? err.message : err}`);
  console.error(`See log: ${logger.path}`);
  process.exit(1);
});
process.on('unhandledRejection', (reason) => {
  logger.error('unhandledRejection', reason && reason.stack ? reason.stack : String(reason));
});

// Hotkeys (InputManager parses stdin/SDL keys and emits these events)
process.on('emu:save', () => host?.saveState(0));
process.on('emu:load', () => host?.loadState(0));
process.on('emu:reset', () => host?.reset());
process.on('emu:controls', () => {
  const on = !settings.get('showControls', true);
  settings.set('showControls', on).save();
  videoOutput.setShowControls(on);
});
process.on('emu:crt', () => {
  const on = !settings.get('video.crt', false);
  settings.set('video.crt', on).save();
  videoOutput.setCrt(on);
});

// Channel switch: hot-swap to the next/prev ROM and flash its channel number
process.on('emu:channel', async (delta) => {
  if (channelSwitching || menuOpen || shuttingDown || !host) return;
  const next = library.step(romPath, delta);
  if (!next || next.romPath === romPath) return;
  channelSwitching = true;
  try {
    // Show TV static (bezel kept, labels blanked) while the next game loads, so
    // the old frame doesn't linger and nothing flashes during the transition.
    videoOutput.suspend();
    videoOutput.setTitle(`${next.title} · ${next.systemName}`);
    videoOutput.startStatic();
    const t0 = Date.now();
    // Auto-save the outgoing game's continue-state before tearing it down.
    if (settings.get('saveStates.autoSave', true)) {
      try { await host.saveState(CONTINUE_SLOT); } catch (e) { logger.warn(`auto-save failed: ${e.message}`); }
    }
    await host.shutdown(); // saves SRAM, frees the core
    host = null;
    await launchGame(next.romPath);
    // Auto-load the incoming game's continue-state, if one exists.
    if (settings.get('saveStates.autoLoad', true) && host.hasState(CONTINUE_SLOT)) {
      try { await host.loadState(CONTINUE_SLOT); } catch (e) { logger.warn(`auto-load failed: ${e.message}`); }
    }
    // Hold the static for a beat even if the load was fast — reads like a TV
    // tuning between channels rather than an instant cut.
    const CHANNEL_STATIC_MS = 300;
    const elapsed = Date.now() - t0;
    if (elapsed < CHANNEL_STATIC_MS) {
      await new Promise((r) => setTimeout(r, CHANNEL_STATIC_MS - elapsed));
    }
    videoOutput.stopStatic();
    videoOutput.resumeOutput();
    videoOutput.showChannel(next.channel, next.systemName);
  } catch (err) {
    videoOutput.stopStatic();
    videoOutput.resumeOutput();
    logger.error(`Channel switch failed: ${err.message}`);
    videoOutput.showToast(`Channel switch failed: ${err.message}`);
  } finally {
    channelSwitching = false;
  }
});

// ESC opens the pause menu (or quits when there's no menu to show)
let menuOpen = false;
process.on('emu:menu', async () => {
  // Ignore during a channel switch: `host` is transiently null mid-reload, and
  // the !host branch below would quit the app instead of opening the menu.
  if (menuOpen || shuttingDown || channelSwitching) return;
  // The menu is drawn in the terminal, so it only needs a TTY — it works even
  // in SDL video mode (menu shows in the terminal; navigate from either window).
  if (!process.stdin.isTTY || !host) {
    await shutdown();
    return;
  }
  menuOpen = true;
  host.pause();
  videoOutput.suspend(); // stop frame writes so they don't clobber the menu
  try {
    const choice = await menu.pauseMenu(basename(romPath));
    if (choice === 'save') await host.saveState(0);
    if (choice === 'load') await host.loadState(0);
    if (choice === 'reset') host.reset();
    if (choice === 'controls') {
      const sys = detectSystem(romPath);
      await menu.controls(sys ? [{ value: sys.system, label: sys.systemName }] : []);
      inputManager.applyBindings(sys?.system || 'default');
      refreshLegend(sys?.system || 'default');
    }
    if (choice === 'setup') {
      await menu.onboard({ graphics: cli_graphics, sdlOk: process.platform === 'darwin' });
      videoOutput.setShowControls(settings.get('showControls', true));
      videoOutput.setCrt(settings.get('video.crt', false));
      applyMaxSize();
      refreshLibrary(); // ROMs folder may have changed
      const sys = detectSystem(romPath);
      inputManager.applyBindings(sys?.system || 'default');
      refreshLegend(sys?.system || 'default');
    }
    if (choice === 'quit') {
      await shutdown();
      return;
    }
    if (choice === 'switch') {
      const next = await pickGame(); // console main menu (ESC there just cancels)
      if (next) {
        await host.shutdown(); // saves SRAM, frees the core
        host = null;
        await launchGame(next);
      }
    }
    videoOutput.requestClear(); // wipe the menu before the game redraws
    videoOutput.resumeOutput();
    host?.resume();
  } catch (err) {
    logger.error(`Menu error: ${err.message}`);
    videoOutput.requestClear();
    videoOutput.resumeOutput();
    videoOutput.showToast(`Menu error: ${err.message}`);
    host?.resume();
  } finally {
    menuOpen = false;
  }
});

// Apply the saved game-window size cap to the live renderer
function applyMaxSize() {
  const ms = settings.get('video.maxSize', '48x16');
  if (ms === 'auto') { videoOutput.setMaxSize(0, 0); return; }
  const m = /^(\d+)x(\d+)$/.exec(ms);
  if (m) videoOutput.setMaxSize(parseInt(m[1], 10), parseInt(m[2], 10));
}

// Open the config menu from the browser; loops until the user backs out
async function openConfigMenu() {
  while (true) {
    const choice = await menu.configMenu();
    if (choice === 'controls') {
      await menu.controls([{ value: 'default', label: 'All systems (default)' }]);
      inputManager.applyBindings('default');
      refreshLegend('default');
    } else if (choice === 'display') {
      await menu.displaySize();
      applyMaxSize();
    } else if (choice === 'crt') {
      const on = !settings.get('video.crt', false);
      settings.set('video.crt', on).save();
      videoOutput.setCrt(on);
    } else if (choice === 'autosave') {
      settings.set('saveStates.autoSave', !settings.get('saveStates.autoSave', true)).save();
    } else if (choice === 'autoload') {
      settings.set('saveStates.autoLoad', !settings.get('saveStates.autoLoad', true)).save();
    } else if (choice === 'setup') {
      await menu.onboard({ graphics: cli_graphics, sdlOk: process.platform === 'darwin' });
      videoOutput.setShowControls(settings.get('showControls', true));
      videoOutput.setCrt(settings.get('video.crt', false));
      applyMaxSize();
      refreshLibrary(); // ROMs folder may have changed
    } else {
      return; // back / ESC
    }
  }
}

// The console-grouped main menu flow: pick a console → pick a game, with a
// Settings entry and a folder-browse fallback. Resolves a ROM path, or null
// when the user quits (ESC at the top level).
async function pickGame() {
  while (true) {
    const choice = await menu.mainMenu(library);
    if (choice === null) return null;               // quit
    if (choice === Menu.CONFIG) { await openConfigMenu(); continue; }
    if (choice === Menu.BROWSE) {
      let picked = await menu.browse(romsRoot);
      while (picked === Menu.CONFIG) { await openConfigMenu(); picked = await menu.browse(romsRoot); }
      if (picked) return picked;
      continue;                                     // backed out of browser → main menu
    }
    const rom = await menu.systemGames(choice);     // choice is a system entry
    if (rom) return rom;                            // else backed out → main menu
  }
}

// On a cold launch, if a continue-state exists for this ROM, ask whether to
// resume it or restart from the beginning (needs a TTY for the menu).
async function maybeResumePrompt() {
  if (!host || !process.stdin.isTTY || shuttingDown) return;
  if (!host.hasState(CONTINUE_SLOT)) return;
  host.pause();
  videoOutput.suspend();
  try {
    const choice = await menu.resumeStatePrompt(basename(romPath));
    if (choice === 'resume') await host.loadState(CONTINUE_SLOT);
  } catch (err) {
    logger.warn(`resume prompt failed: ${err.message}`);
  } finally {
    videoOutput.requestClear();
    videoOutput.resumeOutput();
    host.resume();
  }
}

// Start: launch the given ROM, or open the console main menu to pick one.
try {
  if (!romPath) {
    const picked = await pickGame();
    if (!picked) { await shutdown(); }
    else romPath = picked;
  }
  if (romPath) {
    await launchGame(romPath);
    await maybeResumePrompt();
  }
} catch (err) {
  logger.error('startup failed', err && err.stack ? err.stack : String(err));
  logger.release(); // restore console so the message is visible
  if (useTerminal) {
    process.stdout.write('\x1b[?1049l\x1b[?25h');
  }
  console.error(`Error: ${err.message}`);
  process.exit(1);
}

function printUsage() {
  console.log(`retroemu - Terminal retro game retroemulator`);
  console.log(``);
  console.log(`Usage: retroemu [options] [rom-file]`);
  console.log(``);
  console.log(`Run without a rom-file to open the ROM browser menu.`);
  console.log(``);
  console.log(`Options:`);
  console.log(`  --save-dir <dir>     Directory for save files (default: <rom-dir>/saves)`);
  console.log(`  --frame-skip <n>     Render every Nth frame to terminal (default: 1 for kitty, else 2)`);
  console.log(`  --contrast <n>       Contrast boost, 1.0=normal, 1.5=more contrast (default: 1.0)`);
  console.log(``);
  console.log(`Video output:`);
  console.log(`  --video <mode>       Output mode: auto, terminal, sdl, both (default: auto)`);
  console.log(`                       auto: terminal graphics if supported, else an SDL`);
  console.log(`                       window on macOS, else character art`);
  console.log(`  --scale <n>          SDL window scale factor (default: 2)`);
  console.log(``);
  console.log(`Terminal pixel graphics (real images, not character art):`);
  console.log(`  --pixel-mode <mode>  auto, kitty, sixel, iterm, symbols (default: auto)`);
  console.log(`                       auto uses the best protocol your terminal supports;`);
  console.log(`                       symbols forces classic character-art rendering`);
  console.log(`  --cell-size <WxH>    Terminal cell size in pixels, e.g. 10x20`);
  console.log(`                       (normally auto-detected; use if detection fails)`);
  console.log(`  --sharp              Integer-factor scaling for perfectly square pixels`);
  console.log(`                       (ignores the console's native aspect ratio)`);
  console.log(`  --crt / --no-crt     CRT shader: scanlines + phosphor mask (pixel modes).`);
  console.log(`                       Also toggled with F3 or in the config menu.`);
  console.log(`  --inline             Render in the normal buffer instead of the alternate`);
  console.log(`                       screen: scrollback stays reachable while playing and`);
  console.log(`                       the last frame remains in the terminal after quitting`);
  console.log(`  --max-size <CxR>     Cap the game window at C cols x R rows (default 48x16;`);
  console.log(`                       "auto" fills the terminal). Also set in the config menu.`);
  console.log(``);
  console.log(`Terminal graphics options:`);
  console.log(`  --symbols <type>     Symbol set: block, half, ascii, ascii+block, solid,`);
  console.log(`                       stipple, quad, sextant, octant, braille, matrix (default: block)`);
  console.log(`  --colors <mode>      Color mode: true, 256, 16, 2 (default: true)`);
  console.log(`  --fg-only            Foreground color only (black background)`);
  console.log(`  --dither             Enable Floyd-Steinberg dithering`);
  console.log(``);
  console.log(`Other:`);
  console.log(`  --no-gamepad         Disable gamepad input (keyboard only)`);
  console.log(`  --debug              Verbose logging (same as --log-level debug)`);
  console.log(`  --log-level <lvl>    error, warn, info, debug (default: info)`);
  console.log(`  --log-file <path>    Write the log here (default below)`);
  console.log(`  -h, --help           Show this help`);
  console.log(``);
  console.log(`Logs: ${logger.path}`);
  console.log(``);
  console.log(`ROM files can be provided directly or inside a .zip archive.`);
  console.log(``);
  console.log(`Supported systems:`);
  console.log(`  Nintendo   NES (.nes), SNES (.sfc, .smc), GB/GBC (.gb, .gbc), GBA (.gba)`);
  console.log(`  Sega       Genesis (.md, .gen), Master System (.sms), Game Gear (.gg)`);
  console.log(`  Atari      2600 (.a26), 5200 (.a52), 7800 (.a78), 800/XL/XE, Lynx (.lnx)`);
  console.log(`  NEC        TurboGrafx-16 / PC Engine (.pce)`);
  console.log(`  SNK        Neo Geo Pocket (.ngp, .ngc)`);
  console.log(`  Bandai     WonderSwan (.ws, .wsc)`);
  console.log(`  Other      ColecoVision (.col), Vectrex (.vec)`);
  console.log(`  Computers  ZX Spectrum (.tzx, .z80), MSX (.mx1, .mx2, .rom)`);
  console.log(`  Sony       PlayStation (.iso, .pbp, .m3u)`);
  console.log(``);
  console.log(`Controls:`);
  console.log(`  Gamepad    Automatically detected (2100+ controllers)`);
  console.log(`  Keyboard   Arrow keys, Z/X (B/A), A/S (Y/X), Enter (Start), Shift (Select)`);
  console.log(``);
  console.log(`Hotkeys:`);
  console.log(`  F1         Reset`);
  console.log(`  F2         Show/hide on-screen controls`);
  console.log(`  F5         Save state`);
  console.log(`  F7         Load state`);
  console.log(`  [ / ]      Previous / next channel (jump between games)`);
  console.log(`  ESC        Menu (resume, save/load, reset, controls, setup, switch, quit)`);
  console.log(`  Ctrl+C     Quit immediately`);
  console.log(`  Start+Sel  Quit (gamepad, hold 0.5s)`);
}
