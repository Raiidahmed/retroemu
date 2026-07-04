import { readdirSync, statSync, existsSync } from 'fs';
import { join, resolve, dirname, basename } from 'path';
import { homedir } from 'os';
import { getSupportedExtensions } from '../core/SystemDetector.js';

const KITTY_DELETE_ALL = '\x1b_Ga=d,d=A\x1b\\';

// libretro buttons offered for remapping, per system (falls back to `default`)
export const SYSTEM_BUTTONS = {
  default: ['up', 'down', 'left', 'right', 'b', 'a', 'y', 'x', 'l', 'r', 'start', 'select'],
  nes: ['up', 'down', 'left', 'right', 'b', 'a', 'start', 'select'],
  gb: ['up', 'down', 'left', 'right', 'b', 'a', 'start', 'select'],
  gbc: ['up', 'down', 'left', 'right', 'b', 'a', 'start', 'select'],
  sms: ['up', 'down', 'left', 'right', 'b', 'a', 'start'],
  gg: ['up', 'down', 'left', 'right', 'b', 'a', 'start'],
  gba: ['up', 'down', 'left', 'right', 'b', 'a', 'l', 'r', 'start', 'select'],
  genesis: ['up', 'down', 'left', 'right', 'b', 'a', 'y', 'x', 'l', 'r', 'start', 'select'],
};

const BUTTON_LABEL = {
  up: 'D-Pad Up', down: 'D-Pad Down', left: 'D-Pad Left', right: 'D-Pad Right',
  b: 'B', a: 'A', y: 'Y', x: 'X', l: 'L', r: 'R',
  start: 'Start', select: 'Select',
};

// Terminal menu: ROM browser (startup with no game), in-game pause menu, and
// the controller-mapping screens. Renders with plain ANSI in a region; input
// arrives as 'ui:key' process events from InputManager (kitty protocol aware).
export class Menu {
  constructor({ inputManager, settings = null, inline = false, maxRows = 0 }) {
    this.input = inputManager;
    this.settings = settings;
    this.inline = inline;
    this.maxRows = maxRows;
  }

  _region() {
    const totalCols = process.stdout.columns || 80;
    const totalRows = process.stdout.rows || 24;
    if (this.inline) {
      const rows = Math.min(this.maxRows || 16, totalRows - 1);
      return { top: totalRows - rows, rows, cols: totalCols };
    }
    return { top: 1, rows: totalRows - 1, cols: totalCols };
  }

  _clearRegion(r) {
    let out = KITTY_DELETE_ALL; // drop any game image under the menu
    for (let i = 0; i < r.rows; i++) {
      out += `\x1b[${r.top + i};1H\x1b[0m\x1b[2K`;
    }
    process.stdout.write(out);
  }

  // Run an interactive screen: draw(cursor) renders, onKey(key) returns a
  // final value to resolve with, or undefined to keep going
  _screen(draw, onKey) {
    return new Promise((resolvePromise) => {
      this.input.setUIMode(true);
      const handler = (key) => {
        const result = onKey(key);
        if (result !== undefined) {
          process.removeListener('ui:key', handler);
          this.input.setUIMode(false);
          resolvePromise(result === null ? null : result);
        } else {
          draw();
        }
      };
      process.on('ui:key', handler);
      draw();
    });
  }

  // ── ROM browser ────────────────────────────────────────────────────

  _scanDir(dir) {
    const exts = new Set([...getSupportedExtensions(), '.zip']);
    const entries = [];
    let names;
    try {
      names = readdirSync(dir);
    } catch {
      return entries;
    }
    for (const name of names) {
      if (name.startsWith('.')) continue;
      const full = join(dir, name);
      try {
        if (statSync(full).isDirectory()) {
          entries.push({ name: name + '/', path: full, dir: true });
        } else if (exts.has('.' + name.split('.').pop().toLowerCase())) {
          entries.push({ name, path: full, dir: false });
        }
      } catch {
        // unreadable entry — skip
      }
    }
    entries.sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name));
    return entries;
  }

  // Browse for a ROM starting at startDir. Resolves with the chosen ROM
  // path, or null if the user backed out.
  async browse(startDir) {
    let dir = resolve(startDir);
    let entries = this._scanDir(dir);
    let cursor = 0;
    let scroll = 0;
    let filter = '';

    const filtered = () =>
      filter ? entries.filter((e) => e.name.toLowerCase().includes(filter)) : entries;

    const draw = () => {
      const r = this._region();
      const list = filtered();
      const visible = r.rows - 3;
      if (cursor >= list.length) cursor = Math.max(0, list.length - 1);
      if (cursor < scroll) scroll = cursor;
      if (cursor >= scroll + visible) scroll = cursor - visible + 1;

      this._clearRegion(r);
      let out = `\x1b[${r.top};1H\x1b[1;36m retroemu \x1b[22m ${dir}\x1b[0m`;
      out += `\x1b[${r.top + 1};1H\x1b[90m ${filter ? `filter: ${filter}` : 'type to filter'}\x1b[0m`;
      for (let i = 0; i < visible; i++) {
        const e = list[scroll + i];
        if (!e) break;
        const sel = scroll + i === cursor;
        const label = ` ${e.dir ? '\x1b[1m' : ''}${e.name}`.slice(0, r.cols - 2);
        out += `\x1b[${r.top + 2 + i};1H${sel ? '\x1b[7m' : ''}${label}\x1b[0m`;
      }
      const base = list.length ? 'Enter open · Backspace up' : 'no ROMs here · Backspace up';
      out += `\x1b[${r.top + r.rows - 1};1H\x1b[90m ${base} · Tab settings · ESC quit\x1b[0m`;
      process.stdout.write(out);
    };

    return this._screen(draw, (key) => {
      const list = filtered();
      if (key === 'tab') return Menu.CONFIG;
      else if (key === 'up') cursor = Math.max(0, cursor - 1);
      else if (key === 'down') cursor = Math.min(list.length - 1, cursor + 1);
      else if (key === 'return' && list[cursor]) {
        const e = list[cursor];
        if (e.dir) {
          dir = e.path;
          entries = this._scanDir(dir);
          cursor = 0; scroll = 0; filter = '';
        } else {
          return e.path;
        }
      } else if (key === 'backspace') {
        if (filter) {
          filter = filter.slice(0, -1);
        } else {
          const parent = dirname(dir);
          if (parent !== dir) {
            const from = basename(dir) + '/';
            dir = parent;
            entries = this._scanDir(dir);
            cursor = Math.max(0, entries.findIndex((e) => e.name === from));
            scroll = 0;
          }
        }
      } else if (key === 'esc') {
        return null;
      } else if (key.length === 1 && key >= ' ') {
        filter += key.toLowerCase();
        cursor = 0; scroll = 0;
      }
      return undefined;
    });
  }

  // ── Console-grouped main menu ──────────────────────────────────────

  // Top-level menu: lists consoles (from Library.systems(), with game counts),
  // plus a Settings row and a folder-browse fallback. Resolves with a system
  // entry object (pass to systemGames), Menu.CONFIG, Menu.BROWSE, or null (quit).
  async mainMenu(library) {
    const systems = library.systems();
    const rows = systems.map((s) => ({ kind: 'system', entry: s }));
    if (systems.length) rows.push({ kind: 'sep' });
    rows.push({ kind: 'action', value: Menu.CONFIG, label: '⚙  Settings' });
    rows.push({ kind: 'action', value: Menu.BROWSE, label: '⌕  Browse folders…' });

    const isSel = (i) => rows[i] && rows[i].kind !== 'sep';
    let cursor = Math.max(0, rows.findIndex((_, i) => isSel(i)));
    let scroll = 0;
    const move = (dir) => {
      let i = cursor;
      for (let n = 0; n < rows.length; n++) {
        i = (i + dir + rows.length) % rows.length;
        if (isSel(i)) { cursor = i; return; }
      }
    };

    const draw = () => {
      const r = this._region();
      this._clearRegion(r);
      const empty = systems.length === 0;
      let out = `\x1b[${r.top};1H\x1b[1;36m retroemu\x1b[0m`;
      let firstRow = r.top + 2;
      if (empty) {
        out += `\x1b[${r.top + 1};1H\x1b[90m No ROMs found in ${String(library.romsDir).slice(0, r.cols - 20)}\x1b[0m`;
        out += `\x1b[${r.top + 2};1H\x1b[90m Open Settings → Setup to choose your ROMs folder.\x1b[0m`;
        firstRow = r.top + 4;
      }
      const visible = Math.max(1, r.rows - (firstRow - r.top) - 1);
      if (cursor >= scroll + visible) scroll = cursor - visible + 1;
      if (cursor < scroll) scroll = cursor;
      for (let i = 0; i < visible; i++) {
        const row = rows[scroll + i];
        if (!row) break;
        const y = firstRow + i;
        if (row.kind === 'sep') {
          out += `\x1b[${y};1H\x1b[90m ${'─'.repeat(Math.min(20, Math.max(0, r.cols - 2)))}\x1b[0m`;
        } else if (row.kind === 'system') {
          const sel = scroll + i === cursor;
          const badge = `(${row.entry.count})`;
          const w = Math.min(r.cols - 2, 40);
          const line = (` ${row.entry.systemName}`).padEnd(Math.max(0, w - badge.length - 1)) + badge + ' ';
          out += `\x1b[${y};1H${sel ? '\x1b[7m' : ''}${line.slice(0, r.cols - 1)}\x1b[0m`;
        } else {
          const sel = scroll + i === cursor;
          out += `\x1b[${y};1H${sel ? '\x1b[7m' : ''} ${row.label.slice(0, r.cols - 2)}\x1b[0m`;
        }
      }
      out += `\x1b[${r.top + r.rows - 1};1H\x1b[90m Enter open · ESC quit\x1b[0m`;
      process.stdout.write(out);
    };

    return this._screen(draw, (key) => {
      if (key === 'up') move(-1);
      else if (key === 'down') move(1);
      else if (key === 'return') {
        const row = rows[cursor];
        if (!row || row.kind === 'sep') return undefined;
        return row.kind === 'system' ? row.entry : row.value;
      } else if (key === 'esc') return null;
      return undefined;
    });
  }

  // Games for one console (from a mainMenu system entry). Title-sorted, with
  // type-to-filter. Resolves a ROM path (Enter), or null (Backspace/ESC = back).
  async systemGames(entry) {
    const games = entry.games; // already title-sorted
    let cursor = 0, scroll = 0, filter = '';
    const filtered = () => (filter ? games.filter((g) => g.title.toLowerCase().includes(filter)) : games);

    const draw = () => {
      const r = this._region();
      const list = filtered();
      const visible = r.rows - 3;
      if (cursor >= list.length) cursor = Math.max(0, list.length - 1);
      if (cursor < scroll) scroll = cursor;
      if (cursor >= scroll + visible) scroll = cursor - visible + 1;
      this._clearRegion(r);
      let out = `\x1b[${r.top};1H\x1b[1;36m ${entry.systemName}\x1b[22m\x1b[90m  (${entry.count})\x1b[0m`;
      out += `\x1b[${r.top + 1};1H\x1b[90m ${filter ? `filter: ${filter}` : 'type to filter'}\x1b[0m`;
      for (let i = 0; i < visible; i++) {
        const g = list[scroll + i];
        if (!g) break;
        const sel = scroll + i === cursor;
        const label = ` ${g.title}`.slice(0, r.cols - 2);
        out += `\x1b[${r.top + 2 + i};1H${sel ? '\x1b[7m' : ''}${label}\x1b[0m`;
      }
      const base = list.length ? 'Enter play · Backspace back' : 'no matches · Backspace back';
      out += `\x1b[${r.top + r.rows - 1};1H\x1b[90m ${base} · ESC back\x1b[0m`;
      process.stdout.write(out);
    };

    return this._screen(draw, (key) => {
      const list = filtered();
      if (key === 'up') cursor = Math.max(0, cursor - 1);
      else if (key === 'down') cursor = Math.min(list.length - 1, cursor + 1);
      else if (key === 'return' && list[cursor]) return list[cursor].romPath;
      else if (key === 'backspace') {
        if (filter) { filter = filter.slice(0, -1); cursor = 0; scroll = 0; }
        else return null; // back to consoles
      } else if (key === 'esc') return null;
      else if (typeof key === 'string' && key.length === 1 && key >= ' ') {
        filter += key.toLowerCase(); cursor = 0; scroll = 0;
      }
      return undefined;
    });
  }

  // ── In-game pause menu ─────────────────────────────────────────────

  // Resolves with: 'resume' | 'save' | 'load' | 'reset' | 'switch' | 'quit'
  async pauseMenu(romName) {
    const items = [
      { key: 'resume', label: 'Resume' },
      { key: 'save', label: 'Save State' },
      { key: 'load', label: 'Load State' },
      { key: 'reset', label: 'Reset Game' },
      { key: 'controls', label: 'Controls' },
      { key: 'setup', label: 'Setup Wizard' },
      { key: 'switch', label: 'Switch Game' },
      { key: 'quit', label: 'Quit' },
    ];
    let cursor = 0;

    const draw = () => {
      const r = this._region();
      this._clearRegion(r);
      const w = Math.max(romName.length + 4, 28);
      const left = Math.max(1, Math.floor((r.cols - w) / 2));
      const top = Math.max(r.top, r.top + Math.floor((r.rows - items.length - 4) / 2));
      let out = `\x1b[${top};${left}H\x1b[1;36m ${romName.slice(0, w)}\x1b[0m`;
      items.forEach((item, i) => {
        const sel = i === cursor;
        out += `\x1b[${top + 2 + i};${left}H${sel ? '\x1b[7m' : ''}  ${item.label.padEnd(w - 4)}\x1b[0m`;
      });
      out += `\x1b[${top + items.length + 3};${left}H\x1b[90m Enter select · ESC resume\x1b[0m`;
      process.stdout.write(out);
    };

    return this._screen(draw, (key) => {
      if (key === 'up') cursor = (cursor + items.length - 1) % items.length;
      else if (key === 'down') cursor = (cursor + 1) % items.length;
      else if (key === 'return') return items[cursor].key;
      else if (key === 'esc') return 'resume';
      return undefined;
    });
  }

  // Config menu reachable from the browser (Tab). Resolves an action string.
  async configMenu() {
    const s = this.settings;
    const crtOn = s && s.get('video.crt', false);
    const autoSave = s && s.get('saveStates.autoSave', true);
    const autoLoad = s && s.get('saveStates.autoLoad', true);
    return this._pick('Settings', [
      { value: 'controls', label: 'Controls (remap keys / gamepad)' },
      { value: 'display', label: 'Display size' },
      { value: 'crt', label: `CRT effect: ${crtOn ? 'On' : 'Off'}` },
      { value: 'autosave', label: `Auto-save on channel switch/quit: ${autoSave ? 'On' : 'Off'}` },
      { value: 'autoload', label: `Auto-load when switching back: ${autoLoad ? 'On' : 'Off'}` },
      { value: 'setup', label: 'Setup Wizard (ROMs folder, display)' },
      { value: 'back', label: 'Back to browser' },
    ]);
  }

  // Cold-start prompt when a continue-state exists. Resolves 'resume' | 'restart'
  // (ESC defaults to resume — least surprising when a save is present).
  async resumeStatePrompt(romName) {
    const choice = await this._pick(`${String(romName).slice(0, 40)} — saved state found`, [
      { value: 'resume', label: 'Resume where you left off' },
      { value: 'restart', label: 'Restart from the beginning' },
    ], { hint: 'Enter select' });
    return choice || 'resume';
  }

  // Choose the game-window size cap. Persists video.maxSize and returns the
  // chosen value ("48x16" | "auto" | "WxH"), or null if cancelled.
  async displaySize() {
    if (!this.settings) return null;
    const cur = this.settings.get('video.maxSize', '48x16');
    let choice = await this._pick(`Display size — currently ${cur}`, [
      { value: '48x16', label: '48 x 16   (default)' },
      { value: '64x22', label: '64 x 22   (larger)' },
      { value: '80x28', label: '80 x 28   (largest)' },
      { value: 'auto', label: 'Auto — fill the terminal' },
      { value: 'custom', label: 'Custom…' },
    ]);
    if (choice == null) return null;
    if (choice === 'custom') {
      const entered = await this._textInput('Size as COLSxROWS (e.g. 56x18)', cur === 'auto' ? '48x16' : cur);
      if (!entered || !/^\d+x\d+$/.test(entered)) return null;
      choice = entered;
    }
    this.settings.set('video.maxSize', choice).save();
    return choice;
  }

  // ── Controller mapping ─────────────────────────────────────────────

  // Generic vertical list picker. items: [{label, value}]. Resolves value, or
  // null on ESC/back.
  _pick(title, items, { hint = 'Enter select · ESC back' } = {}) {
    let cursor = 0;
    const draw = () => {
      const r = this._region();
      this._clearRegion(r);
      const visible = r.rows - 3;
      let scroll = 0;
      if (cursor >= scroll + visible) scroll = cursor - visible + 1;
      let out = `\x1b[${r.top};1H\x1b[1;36m ${title}\x1b[0m`;
      for (let i = 0; i < visible; i++) {
        const it = items[scroll + i];
        if (!it) break;
        const sel = scroll + i === cursor;
        out += `\x1b[${r.top + 2 + i};1H${sel ? '\x1b[7m' : ''} ${String(it.label).slice(0, r.cols - 2)}\x1b[0m`;
      }
      out += `\x1b[${r.top + r.rows - 1};1H\x1b[90m ${hint}\x1b[0m`;
      process.stdout.write(out);
    };
    return this._screen(draw, (key) => {
      if (key === 'up') cursor = (cursor + items.length - 1) % items.length;
      else if (key === 'down') cursor = (cursor + 1) % items.length;
      else if (key === 'return') return items[cursor] ? items[cursor].value : null;
      else if (key === 'esc' || key === 'backspace') return null;
      return undefined;
    });
  }

  // Full controls flow: pick system → device → remap buttons. `systems` is a
  // list of {value, label} the caller offers (e.g. systems that have ROMs).
  async controls(systems) {
    if (!this.settings) return;
    const list = systems && systems.length
      ? systems
      : [{ value: 'default', label: 'All systems (default)' }];
    while (true) {
      const system = list.length === 1
        ? list[0].value
        : await this._pick('Controls — choose system', list);
      if (system == null) return;
      const device = await this._pick(`Controls — ${system}`, [
        { value: 'keyboard', label: 'Keyboard' },
        { value: 'gamepad', label: 'Gamepad' },
      ]);
      if (device == null) {
        if (list.length === 1) return; // nowhere to go back to
        continue;
      }
      await this._remapButtons(system, device);
      if (list.length === 1) return;
    }
  }

  async _remapButtons(system, device) {
    const buttons = SYSTEM_BUTTONS[system] || SYSTEM_BUTTONS.default;
    let cursor = 0;
    let capturing = false;

    const draw = () => {
      const r = this._region();
      this._clearRegion(r);
      const mapping = this.settings.bindingsFor(system, device);
      let out = `\x1b[${r.top};1H\x1b[1;36m ${system} · ${device}\x1b[0m`;
      buttons.forEach((btn, i) => {
        const sel = i === cursor;
        const bound = mapping[btn] || '—';
        const label = (BUTTON_LABEL[btn] || btn).padEnd(12);
        out += `\x1b[${r.top + 2 + i};1H${sel ? '\x1b[7m' : ''} ${label} ${bound}\x1b[0m`;
      });
      const hint = capturing
        ? (device === 'keyboard' ? 'Press a key… (ESC cancels)' : 'Press a gamepad button… (ESC cancels)')
        : 'Enter remap · ESC back';
      out += `\x1b[${r.top + r.rows - 1};1H\x1b[90m ${hint}\x1b[0m`;
      process.stdout.write(out);
    };

    while (true) {
      const action = await this._screen(draw, (key) => {
        if (key === 'up') cursor = (cursor + buttons.length - 1) % buttons.length;
        else if (key === 'down') cursor = (cursor + 1) % buttons.length;
        else if (key === 'return') return { capture: buttons[cursor] };
        else if (key === 'esc' || key === 'backspace') return 'back';
        return undefined;
      });
      if (action === 'back' || action == null) return;
      if (action.capture) {
        capturing = true;
        draw();
        const token = device === 'keyboard'
          ? await this.input.awaitKey()
          : await this.input.awaitGamepadButton();
        capturing = false;
        if (token) {
          const mapping = this.settings.bindingsFor(system, device);
          mapping[action.capture] = token;
          this.settings.setBindings(system, device, mapping);
          this.settings.save();
          this.input.applyBindings(this.input._system); // live-apply if same system
        }
      }
    }
  }

  // ── Text input ─────────────────────────────────────────────────────

  // Single-line text editor. Resolves the entered string, or null on ESC.
  _textInput(title, initial = '') {
    let buf = initial;
    const draw = () => {
      const r = this._region();
      this._clearRegion(r);
      let out = `\x1b[${r.top};1H\x1b[1;36m ${title}\x1b[0m`;
      out += `\x1b[${r.top + 2};1H > ${buf}\x1b[7m \x1b[0m`;
      out += `\x1b[${r.top + r.rows - 1};1H\x1b[90m Enter confirm · ESC cancel\x1b[0m`;
      process.stdout.write(out);
    };
    return this._screen(draw, (key) => {
      if (key === 'return') return buf;
      if (key === 'esc') return null;
      if (key === 'backspace') { buf = buf.slice(0, -1); return undefined; }
      if (key === 'space') { buf += ' '; return undefined; }
      if (typeof key === 'string' && key.length === 1 && key >= ' ') { buf += key; return undefined; }
      return undefined;
    });
  }

  // ── First-run onboarding wizard ────────────────────────────────────

  // Runs the setup flow, persisting to Settings. `caps` = { graphics, sdlOk }.
  // Returns when complete (or the user backs all the way out).
  async onboard(caps = {}) {
    if (!this.settings) return;

    // 1. Welcome
    await this._message('Welcome to retroemu', [
      'Let\'s set up your ROMs, display, and controls.',
      '',
      'Press Enter to begin · ESC to skip.',
    ]);

    // 2. ROMs directory
    await this._message('ROMs', [
      'retroemu ships no games — point it at ROM files you own.',
      'Systems are auto-detected by extension (.nes, .sfc, .gb,',
      '.gba, .md, …); .zip archives are extracted automatically.',
      '',
      'Next: pick the folder to scan (subfolders are fine).',
    ]);
    let romsDir = this.settings.get('romsDir', join(homedir(), 'roms'));
    while (true) {
      const choice = await this._pick(`ROMs folder — ${romsDir}`, [
        { value: 'keep', label: existsSync(romsDir) ? 'Use this folder' : 'Use this folder (does not exist yet)' },
        { value: 'edit', label: 'Type a different path' },
      ]);
      if (choice === 'edit') {
        const entered = await this._textInput('ROMs folder path', romsDir);
        if (entered) romsDir = resolve(entered.replace(/^~/, homedir()));
        continue;
      }
      break; // keep (or ESC)
    }
    this.settings.set('romsDir', romsDir);

    // 3. Display / terminal setup
    const g = caps.graphics || { kitty: false, iterm: false, sixel: false, any: false };
    const detected = g.kitty ? 'Kitty graphics' : g.iterm ? 'iTerm2 images'
      : g.sixel ? 'Sixel' : 'no inline-image protocol';
    const rec = g.any ? 'auto (real images in this terminal)'
      : (caps.sdlOk ? 'auto (opens an SDL window)' : 'auto (character art)');
    const displayLines = [
      `Detected: ${detected}.`,
      `Recommended video mode: ${rec}.`,
      '',
    ];
    if (g.any) {
      displayLines.push('This terminal can draw real game images. Nice.', '');
    } else {
      // Cold-start guidance: how to get the best picture from here.
      displayLines.push(
        'For sharp, real-image video, run retroemu from a',
        'graphics-capable terminal — Ghostty, kitty, WezTerm, or iTerm2.',
        caps.sdlOk
          ? 'Without one, macOS opens a native game window (SDL) — that works too.'
          : 'Without one, games render as truecolor character art.',
        '');
    }
    displayLines.push('Press Enter to choose your video mode.');
    await this._message('Display', displayLines);
    const mode = await this._pick('Video mode', [
      { value: 'auto', label: 'Auto (recommended)' },
      { value: 'terminal', label: 'Terminal (image or character art)' },
      { value: 'sdl', label: 'SDL window' },
    ]);
    if (mode) this.settings.set('video.mode', mode);
    const inline = await this._pick('Terminal layout', [
      { value: false, label: 'Fullscreen (alternate screen)' },
      { value: true, label: 'Inline (keeps your scrollback)' },
    ]);
    if (inline !== null) this.settings.set('video.inline', inline);

    // Game-window size
    await this.displaySize();

    // CRT effect
    const crtChoice = await this._pick('CRT effect (scanlines)', [
      { value: false, label: 'Off (crisp pixels)' },
      { value: true, label: 'On — retro scanlines + phosphor mask' },
    ]);
    if (crtChoice !== null) this.settings.set('video.crt', crtChoice);

    // 4. Controls
    const ctl = await this._pick('Controls', [
      { value: 'keep', label: 'Keep default controls' },
      { value: 'custom', label: 'Customize now' },
    ]);
    if (ctl === 'custom') {
      await this.controls([{ value: 'default', label: 'All systems (default)' }]);
    }

    // 5. Done
    this.settings.set('firstRunComplete', true);
    this.settings.save();
    await this._message('All set!', [
      `ROMs: ${romsDir}`,
      `Video: ${this.settings.get('video.mode')}${this.settings.get('video.inline') ? ' · inline' : ''}`,
      '',
      'Press ESC in-game for the pause menu; if anything goes wrong,',
      'logs are at ~/.config/retroemu/logs/retroemu.log.',
      '',
      'Press Enter to continue. Re-run anytime from the menu → Setup.',
    ]);
  }

  // Show a message screen; resolves on Enter/ESC.
  _message(title, lines) {
    const draw = () => {
      const r = this._region();
      this._clearRegion(r);
      let out = `\x1b[${r.top};1H\x1b[1;36m ${title}\x1b[0m`;
      lines.forEach((ln, i) => {
        out += `\x1b[${r.top + 2 + i};1H\x1b[0m ${ln}\x1b[0m`;
      });
      process.stdout.write(out);
    };
    return this._screen(draw, (key) => {
      if (key === 'return' || key === 'esc') return true;
      return undefined;
    });
  }
}

// Sentinel returned by browse() when the user opens the config menu (Tab)
Menu.CONFIG = Symbol('menu-config');
// Sentinel returned by mainMenu() when the user picks the folder-browse row
Menu.BROWSE = Symbol('menu-browse');
