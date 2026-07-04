import { installNavigatorShim } from 'gamepad-node';
import { appendFileSync } from 'fs';
import { LIBRETRO_TO_W3C, axisToLibretro } from './InputMap.js';
import {
  RETRO_DEVICE_JOYPAD,
  RETRO_DEVICE_ANALOG,
  RETRO_DEVICE_INDEX_ANALOG_LEFT,
  RETRO_DEVICE_INDEX_ANALOG_RIGHT,
  RETRO_DEVICE_ID_ANALOG_X,
  RETRO_DEVICE_ID_ANALOG_Y,
  JOYPAD_MASK,
} from '../constants/libretro.js';

// libretro joypad button name -> id, and the reverse
const BUTTON_ID = {
  b: 0, y: 1, select: 2, start: 3, up: 4, down: 5, left: 6, right: 7,
  a: 8, x: 9, l: 10, r: 11, l2: 12, r2: 13, l3: 14, r3: 15,
};
const ID_BUTTON = Object.fromEntries(Object.entries(BUTTON_ID).map(([k, v]) => [v, k]));

export class InputManager {
  constructor(options = {}) {
    this.disableGamepad = options.disableGamepad || false;
    this.debugInput = options.debugInput || false;
    this.settings = options.settings || null; // optional Settings for remapping
    this._captureCb = null; // one-shot key-capture callback (binding UI)
    this.manager = this.disableGamepad ? null : installNavigatorShim({ sdl: options.sdl });
    this.currentGamepads = [];
    this._debugLoggedButtons = new Set(); // Avoid spam
    this._exitComboHeld = 0; // Frames Start+Select held together

    // Keyboard state for players without controllers.
    // Terminals only send key *repeat* events (no keyup), so by default a key
    // counts as held for an adaptive window after each event: long enough to
    // bridge the OS initial-repeat delay, short once repeats are flowing.
    // Terminals speaking the kitty keyboard protocol (Ghostty, Kitty, WezTerm)
    // send real press/release events instead — exact hold state, no windows.
    this._keyLastPressed = new Map(); // id -> { frame, window }
    this._keysDown = new Set(); // exact hold state (kitty protocol)
    this._sdlKeysDown = new Set(); // exact hold state (SDL window keyboard)
    this._kittyProtocol = false; // true once the protocol is enabled
    this._protocolPushed = false; // true if we pushed kitty flags (must pop)
    this._terminalRestored = false; // idempotency guard for teardown
    this._currentFrame = 0;
    this._uiMode = false; // route keys to 'ui:key' events (menu) instead of game
    this._carry = ''; // partial escape sequence split across reads
    this._sdlWindow = null;
    this._setupKeyboard();
  }

  // While true, parsed keys are emitted as process 'ui:key' events for menu
  // navigation instead of feeding the game
  setUIMode(on) {
    this._uiMode = !!on;
    this._keysDown.clear();
    this._keyLastPressed.clear();
  }

  // Register SDL window for keyboard events (when SDL video is active)
  setSDLWindow(sdlWindow) {
    if (!sdlWindow) return;
    this._sdlWindow = sdlWindow;

    // SDL key names to libretro button IDs
    const sdlKeyMap = {
      up: 4,       // JOYPAD_UP
      down: 5,     // JOYPAD_DOWN
      left: 6,     // JOYPAD_LEFT
      right: 7,    // JOYPAD_RIGHT
      z: 0,        // JOYPAD_B (action button)
      x: 8,        // JOYPAD_A
      a: 1,        // JOYPAD_Y
      s: 9,        // JOYPAD_X
      return: 3,   // JOYPAD_START
      enter: 3,    // JOYPAD_START (alternate)
      shift: 2,    // JOYPAD_SELECT
      q: 10,       // JOYPAD_L
      w: 11,       // JOYPAD_R
    };

    sdlWindow.on('keyDown', (e) => {
      const key = e.key?.toLowerCase();

      // While a menu is open, route keys to menu navigation (so SDL-mode users
      // can drive the terminal-drawn menu from the game window).
      if (this._uiMode) {
        const nav = { escape: 'esc', return: 'return', enter: 'return', backspace: 'backspace', space: 'space', tab: 'tab' };
        const token = nav[key] || (key && key.length === 1 ? key : ['up', 'down', 'left', 'right'].includes(key) ? key : null);
        if (token) process.emit('ui:key', token);
        return;
      }

      // ESC opens the menu (cli decides whether that means quit)
      if (key === 'escape') {
        process.emit('emu:menu');
        return;
      }
      // F1 = reset, F5 = save, F7 = load
      if (key === 'f1') process.emit('emu:reset');
      if (key === 'f5') process.emit('emu:save');
      if (key === 'f7') process.emit('emu:load');

      const id = sdlKeyMap[key];
      if (id !== undefined) {
        this._sdlKeysDown.add(id);
      }
    });

    // SDL delivers real keyup events — exact hold state
    sdlWindow.on('keyUp', (e) => {
      const id = sdlKeyMap[e.key?.toLowerCase()];
      if (id !== undefined) {
        this._sdlKeysDown.delete(id);
      }
    });
  }

  poll() {
    this._currentFrame++;
    if (!this.disableGamepad) {
      const gamepads = navigator.getGamepads().filter((gp) => gp !== null);

      // Log gamepad info once
      if (this.debugInput && gamepads.length > 0 && !this._loggedGamepadInfo) {
        this._loggedGamepadInfo = true;
        const gp = gamepads[0];
        appendFileSync('/tmp/emu-input.log', `\n=== Gamepad: ${gp.id} ===\n`);
        appendFileSync('/tmp/emu-input.log', `Buttons: ${gp.buttons.length}, Axes: ${gp.axes.length}\n`);
        gp.buttons.forEach((btn, i) => {
          if (btn.pressed || btn.value > 0.1) {
            appendFileSync('/tmp/emu-input.log', `  btn[${i}] pressed=${btn.pressed} value=${btn.value}\n`);
          }
        });
        gp.axes.forEach((val, i) => {
          if (Math.abs(val) > 0.1) {
            appendFileSync('/tmp/emu-input.log', `  axis[${i}] = ${val}\n`);
          }
        });
      }

      this.currentGamepads = gamepads;

      // Channel switch hotkeys (gamepad): rising-edge on configured buttons
      if (this.settings && gamepads.length > 0) {
        const hk = this.settings.get('hotkeys', {});
        const up = this._padTokenIndex(hk.channelUpPad);
        const down = this._padTokenIndex(hk.channelDownPad);
        const btns = gamepads[0].buttons;
        const prev = this._padChanPrev || {};
        const upNow = up >= 0 && btns[up]?.pressed;
        const downNow = down >= 0 && btns[down]?.pressed;
        if (upNow && !prev.up) process.emit('emu:channel', 1);
        else if (downNow && !prev.down) process.emit('emu:channel', -1);
        this._padChanPrev = { up: upNow, down: downNow };
      }

      // Check for Start+Select exit combo (buttons 8 and 9)
      if (gamepads.length > 0) {
        const gp = gamepads[0];
        const startPressed = gp.buttons[9]?.pressed;
        const selectPressed = gp.buttons[8]?.pressed;
        if (startPressed && selectPressed) {
          this._exitComboHeld++;
          // Exit after ~0.5 seconds (30 frames at 60fps)
          if (this._exitComboHeld >= 30) {
            process.emit('SIGINT');
          }
        } else {
          this._exitComboHeld = 0;
        }
      }
    }
  }

  getState(port, device, index, id) {
    // Try gamepad first, fall back to keyboard for port 0
    const gamepad = this.currentGamepads[port];

    if (device === RETRO_DEVICE_JOYPAD) {
      // Handle bitmask query (all buttons at once)
      if (id === JOYPAD_MASK) {
        let mask = 0;
        for (let btnId = 0; btnId < 16; btnId++) {
          if (this._getButtonState(gamepad, port, btnId)) {
            mask |= (1 << btnId);
          }
        }
        return mask;
      }

      if (id < 0 || id >= 16) return 0;
      return this._getButtonState(gamepad, port, id) ? 1 : 0;
    }

    if (device === RETRO_DEVICE_ANALOG && gamepad) {
      // Analog stick input
      // index: LEFT=0, RIGHT=1
      // id: X=0, Y=1
      let axisIndex;
      if (index === RETRO_DEVICE_INDEX_ANALOG_LEFT) {
        axisIndex = id === RETRO_DEVICE_ID_ANALOG_X ? 0 : 1;
      } else if (index === RETRO_DEVICE_INDEX_ANALOG_RIGHT) {
        axisIndex = id === RETRO_DEVICE_ID_ANALOG_X ? 2 : 3;
      } else {
        return 0;
      }

      if (axisIndex < gamepad.axes.length) {
        return axisToLibretro(gamepad.axes[axisIndex]);
      }
    }

    return 0;
  }

  _getButtonState(gamepad, port, id) {
    // Gamepad input
    if (gamepad) {
      const w3cIndex = (this._padOverride && this._padOverride[id] !== undefined)
        ? this._padOverride[id]
        : LIBRETRO_TO_W3C[id];
      if (w3cIndex >= 0 && w3cIndex < gamepad.buttons.length) {
        const btn = gamepad.buttons[w3cIndex];
        if (btn?.pressed) {
          if (this.debugInput && !this._debugLoggedButtons.has(id)) {
            appendFileSync('/tmp/emu-input.log', `Button: libretro=${id} w3c=${w3cIndex} value=${btn.value}\n`);
            this._debugLoggedButtons.add(id);
          }
          return true;
        } else {
          this._debugLoggedButtons.delete(id);
        }
      }
    }

    // Keyboard fallback for port 0
    if (port === 0 && !this._uiMode) {
      if (this._sdlKeysDown.has(id)) return true;
      if (this._kittyProtocol) return this._keysDown.has(id);
      const entry = this._keyLastPressed.get(id);
      if (entry && (this._currentFrame - entry.frame) < entry.window) {
        return true;
      }
    }

    return false;
  }

  // Built-in default: physical key token -> libretro button id. Used when no
  // Settings are supplied. Bindings in Settings can override per system.
  _defaultKeyMap() {
    return {
      up: 4, down: 5, left: 6, right: 7,
      z: 0, x: 8, a: 1, s: 9,
      return: 3, shift: 2, q: 10, w: 11,
    };
  }

  // Rebuild the active key->buttonId map for a system from Settings bindings.
  // Also builds a gamepad button-id -> W3C index override map (empty = use the
  // built-in positional mapping).
  applyBindings(system) {
    this._system = system || 'default';
    if (!this.settings) {
      this._keyMap = this._defaultKeyMap();
      this._padOverride = null;
      return;
    }
    // keyboard: bindings are buttonName -> physicalKey; invert to key -> id
    const kb = this.settings.bindingsFor(this._system, 'keyboard');
    const keyMap = {};
    for (const [btn, key] of Object.entries(kb)) {
      if (key && BUTTON_ID[btn] !== undefined) keyMap[key.toLowerCase()] = BUTTON_ID[btn];
    }
    this._keyMap = Object.keys(keyMap).length ? keyMap : this._defaultKeyMap();
    // gamepad: bindings are buttonName -> "b<w3cIndex>"; build id -> index
    const pad = this.settings.bindingsFor(this._system, 'gamepad');
    const override = {};
    for (const [btn, tok] of Object.entries(pad)) {
      const m = /^b(\d+)$/.exec(tok || '');
      if (m && BUTTON_ID[btn] !== undefined) override[BUTTON_ID[btn]] = parseInt(m[1], 10);
    }
    this._padOverride = Object.keys(override).length ? override : null;
  }

  _setupKeyboard() {
    const keyMap = this._defaultKeyMap();

    if (process.stdin.isTTY) {
      process.stdin.setRawMode(true);
      process.stdin.resume();
      process.stdin.setEncoding('utf8');

      process.stdin.on('data', (chunk) => this._handleInput(chunk));

      // ASK whether the terminal supports the kitty keyboard protocol — this
      // query (CSI ? u) enables nothing. Only if the terminal replies (with
      // CSI ? <flags> u, caught in _handleInput) do we push our flags. Ones
      // that don't support it never reply, so we never leave flags enabled
      // that they can't clear (the "keyboard broken after quit" bug); those
      // use the repeat-window fallback instead.
      process.stdout.write('\u001b[?u');
    }

    // Store the key map for lookups (may be replaced by applyBindings)
    this._keyMap = keyMap;
    this._padOverride = null;
    this._system = 'default';

    // Kitty-protocol unicode codepoints -> key names
    this._codeMap = {
      27: 'esc', 13: 'return', 9: 'tab', 127: 'backspace',
      122: 'z', 120: 'x', 97: 'a', 115: 's', 113: 'q', 119: 'w',
      57441: 'shift', 57447: 'shift', // left/right shift
    };
  }

  _handleInput(data) {
    data = this._carry + data;
    this._carry = '';

    // Hold back a *partial* escape sequence for the next read — but a lone
    // ESC byte with nothing after it is the legacy Escape key, not a prefix
    const partial = data.match(/\u001b(\[[?0-9;:]*)?$/);
    if (partial && !(partial[0] === '\u001b' && data.length === 1)) {
      this._carry = data.slice(partial.index);
      data = data.slice(0, partial.index);
    }

    // Alternatives: kitty support reply (CSI ? .. u) | CSI seq | SS3 fn key |
    // bare ESC | any other char
    const re = /\u001b\[\?([0-9;:]*)u|\u001b\[([0-9;:]*)([A-Za-z~])|\u001bO([PQRS])|(\u001b)|([\s\S])/g;
    let m;
    while ((m = re.exec(data)) !== null) {
      if (m[1] !== undefined) {
        this._enableKittyProtocol(); // terminal answered our support query
      } else if (m[3] !== undefined) {
        this._handleCsi(m[2], m[3]);
      } else if (m[4] !== undefined) {
        if (m[4] === 'P') this._emitHotkey('emu:reset'); // SS3 F1
      } else if (m[5] !== undefined) {
        this._key('esc', 1); // legacy bare ESC
      } else if (m[6] !== undefined) {
        this._handleChar(m[6]);
      }
    }
  }

  // Called when the terminal confirms kitty keyboard protocol support. Pushes
  // disambiguate(1) + report-event-types(2) + report-all-keys-as-escapes(8)
  // so every key (including letters) yields exact press/release events.
  _enableKittyProtocol() {
    if (this._protocolPushed) return;
    this._protocolPushed = true;
    this._kittyProtocol = true;
    process.stdout.write('\u001b[>11u');
  }

  _handleChar(ch) {
    if (ch === '\u0003') { // Ctrl+C always quits immediately
      process.emit('SIGINT');
      return;
    }
    if (ch === '\r' || ch === '\n') {
      this._key('return', 1);
      return;
    }
    if (ch === '\u007f' || ch === '\b') {
      this._key('backspace', 1);
      return;
    }
    if (ch === '\t') {
      this._key('tab', 1);
      return;
    }
    // Forward all printable keys to _key, which decides: channel hotkey, game
    // button, menu navigation (uiMode), or ignore. Non-button keys are only
    // dropped inside _key, so channel hotkeys like [ / ] still get through.
    if (ch >= ' ') this._key(ch.toLowerCase(), 1);
  }

  // CSI sequence: params like "1;1:3" — second field is mods:event where
  // event is 1=press 2=repeat 3=release (kitty protocol; absent = press)
  _handleCsi(params, final) {
    const parts = params.split(';');
    let event = 1;
    if (parts[1]) {
      const sub = parts[1].split(':');
      if (sub[1]) event = parseInt(sub[1], 10) || 1;
      if (parts[1].includes(':')) this._kittyProtocol = true;
    }

    switch (final) {
      case 'A': return this._key('up', event);
      case 'B': return this._key('down', event);
      case 'C': return this._key('right', event);
      case 'D': return this._key('left', event);
      case 'u': {
        this._kittyProtocol = true;
        const code = parseInt(parts[0].split(':')[0], 10);
        const name = this._codeMap[code] ||
          (code >= 32 && code < 127 ? String.fromCharCode(code).toLowerCase() : null);
        if (name) this._key(name, event);
        return;
      }
      case '~': {
        if (event !== 1) return; // hotkeys act on press only
        const num = parseInt(parts[0], 10);
        if (num === 11) this._emitHotkey('emu:reset'); // F1
        if (num === 12) this._emitHotkey('emu:controls'); // F2 (toggle legend)
        if (num === 13) this._emitHotkey('emu:crt'); // F3 (toggle CRT shader)
        if (num === 15) this._emitHotkey('emu:save');  // F5
        if (num === 18) this._emitHotkey('emu:load');  // F7
        return;
      }
      case 'P':
        if (event === 1) this._emitHotkey('emu:reset'); // F1 (CSI form)
        return;
    }
  }

  _emitHotkey(name) {
    if (!this._uiMode) process.emit(name);
  }

  _key(name, event) {
    // Binding-capture mode: the next key press resolves the capture and is not
    // fed to the game or menu. ESC cancels (resolves null).
    if (this._captureCb) {
      if (event === 1) {
        const cb = this._captureCb;
        this._captureCb = null;
        cb(name === 'esc' ? null : name);
      }
      return;
    }

    if (name === 'esc') {
      if (event !== 1) return;
      // In-game ESC opens the menu; in UI mode the menu handles it
      process.emit(this._uiMode ? 'ui:key' : 'emu:menu', 'esc');
      return;
    }

    if (this._uiMode) {
      if (event !== 3) process.emit('ui:key', name);
      return;
    }

    // Channel switch hotkeys (keyboard) — configurable via settings.hotkeys
    if (event === 1 && this.settings) {
      const hk = this.settings.get('hotkeys', {});
      if (name === hk.channelUp) { process.emit('emu:channel', 1); return; }
      if (name === hk.channelDown) { process.emit('emu:channel', -1); return; }
    }

    const id = this._keyMap[name];
    if (id === undefined) return;

    if (event === 3) { // release (kitty protocol only)
      this._keysDown.delete(id);
      this._keyLastPressed.delete(id);
      return;
    }

    this._keysDown.add(id);

    // Legacy fallback: hold window sized by observed repeat cadence. A fresh
    // press gets a long window to bridge the OS initial-repeat delay; once
    // repeats arrive the window shrinks for snappy release.
    const prev = this._keyLastPressed.get(id);
    const gap = prev ? this._currentFrame - prev.frame : Infinity;
    this._keyLastPressed.set(id, {
      frame: this._currentFrame,
      window: gap <= 15 ? 15 : 40, // ~250ms repeating, ~660ms initial
    });
  }

  // Capture the next key press for the binding UI. Resolves with a physical key
  // token (e.g. 'z', 'up', 'return') or null if cancelled with ESC.
  awaitKey() {
    return new Promise((resolve) => { this._captureCb = resolve; });
  }

  // Map a gamepad hotkey token to a W3C button index. Accepts a libretro
  // button name ('l2','r2','l','r',...) or a raw 'b<index>' token.
  _padTokenIndex(tok) {
    if (!tok || tok === 'nul') return -1;
    const raw = /^b(\d+)$/.exec(tok);
    if (raw) return parseInt(raw[1], 10);
    if (BUTTON_ID[tok] !== undefined) return LIBRETRO_TO_W3C[BUTTON_ID[tok]];
    return -1;
  }

  // Snapshot currently-pressed W3C gamepad button indices on port 0.
  _padPressed() {
    const set = new Set();
    if (this.disableGamepad) return set;
    const gp = navigator.getGamepads().filter(Boolean)[0];
    if (!gp) return set;
    gp.buttons.forEach((b, i) => { if (b?.pressed) set.add(i); });
    return set;
  }

  // Capture the next newly-pressed gamepad button. Resolves with 'b<index>' on a
  // rising edge, or null on timeout. Poll with setInterval (Date.now-free path
  // via a tick counter so it works everywhere).
  awaitGamepadButton(timeoutTicks = 260) {
    return new Promise((resolve) => {
      const baseline = this._padPressed();
      let ticks = 0;
      const iv = setInterval(() => {
        const now = this._padPressed();
        for (const idx of now) {
          if (!baseline.has(idx)) { clearInterval(iv); resolve('b' + idx); return; }
        }
        if (++ticks >= timeoutTicks) { clearInterval(iv); resolve(null); }
      }, 30);
    });
  }

  // Restore the terminal to a sane state. Idempotent and synchronous so it can
  // run from a process 'exit' handler as the last line of defense — this is
  // what prevents a broken keyboard after quitting.
  restoreKeyboard() {
    if (this._terminalRestored) return;
    this._terminalRestored = true;
    // Pop the flags based only on whether we pushed them — never leave the
    // terminal in report-all-keys mode, even if stdin's state has changed.
    if (this._protocolPushed) {
      process.stdout.write('\u001b[<u'); // pop the kitty flags we pushed
      this._protocolPushed = false;
    }
    if (process.stdin.isTTY) {
      try { process.stdin.setRawMode(false); } catch { /* already closed */ }
      process.stdin.removeAllListeners('data');
      process.stdin.pause();
    }
  }

  destroy() {
    // Clean up gamepad manager
    if (this.manager && this.manager.destroy) {
      try {
        this.manager.destroy();
      } catch {
        // Ignore cleanup errors
      }
    }
    this.restoreKeyboard();
  }
}
