import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'fs';
import { homedir } from 'os';
import { join, dirname } from 'path';

// Persistent user config. Stored as JSON at $XDG_CONFIG_HOME/retroemu/settings.json
// (default ~/.config/retroemu/settings.json). Written atomically; missing keys are
// backfilled from DEFAULTS so new fields don't break older files.

export const DEFAULTS = {
  firstRunComplete: false,
  romsDir: join(homedir(), 'roms'),
  video: {
    mode: 'auto',        // auto | terminal | sdl | both
    pixelMode: 'auto',   // auto | kitty | sixel | iterm | symbols
    inline: false,
    sharp: false,
    maxSize: '48x16',    // game window cell cap: "COLSxROWS" or "auto" (fill)
    crt: false,          // CRT shader (scanlines + phosphor mask) in pixel modes
  },
  // Per-system input bindings; 'default' is the fallback for any system without
  // its own entry. Each profile has keyboard{} and gamepad{} maps of
  // buttonName -> input token (key name, or gamepad "b<index>" / "axis…").
  inputBindings: {
    default: {
      keyboard: {
        up: 'up', down: 'down', left: 'left', right: 'right',
        b: 'z', a: 'x', y: 'a', x: 's',
        start: 'return', select: 'shift', l: 'q', r: 'w',
      },
      gamepad: {}, // empty = use built-in positional W3C mapping
    },
  },
  hotkeys: {
    menu: 'esc',
    channelUp: ']',
    channelDown: '[',
    channelUpPad: 'r2',
    channelDownPad: 'l2',
  },
  // Continue-state automation. Uses a dedicated slot (not the manual F5/F7 slot
  // 0) so channel switching never clobbers your quicksaves.
  saveStates: {
    autoSave: true, // save a continue-state when switching away from a channel / quitting
    autoLoad: true, // load it when switching back to that channel
  },
  showControls: true,
};

function configDir() {
  const base = process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
  return join(base, 'retroemu');
}

function configPath() {
  return join(configDir(), 'settings.json');
}

// Deep-merge loaded values over a fresh copy of defaults (plain objects only;
// arrays and scalars are replaced wholesale).
function mergeDefaults(loaded, defaults) {
  const out = Array.isArray(defaults) ? [...defaults] : { ...defaults };
  if (loaded === null || typeof loaded !== 'object' || Array.isArray(loaded)) {
    return loaded === undefined ? out : loaded;
  }
  for (const key of Object.keys(loaded)) {
    const dv = defaults ? defaults[key] : undefined;
    if (dv && typeof dv === 'object' && !Array.isArray(dv) &&
        loaded[key] && typeof loaded[key] === 'object' && !Array.isArray(loaded[key])) {
      out[key] = mergeDefaults(loaded[key], dv);
    } else {
      out[key] = loaded[key];
    }
  }
  return out;
}

export class Settings {
  constructor() {
    this.path = configPath();
    this.data = this._load();
  }

  _load() {
    try {
      const raw = JSON.parse(readFileSync(this.path, 'utf8'));
      return mergeDefaults(raw, DEFAULTS);
    } catch {
      // Missing or corrupt — start from defaults (deep copy)
      return mergeDefaults({}, DEFAULTS);
    }
  }

  save() {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = this.path + '.tmp';
    writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    renameSync(tmp, this.path); // atomic replace
  }

  // Dotted-path getter: get('video.pixelMode')
  get(path, fallback) {
    const v = path.split('.').reduce((o, k) => (o == null ? o : o[k]), this.data);
    return v === undefined ? fallback : v;
  }

  // Dotted-path setter (does not persist until save())
  set(path, value) {
    const keys = path.split('.');
    const last = keys.pop();
    let o = this.data;
    for (const k of keys) {
      if (o[k] == null || typeof o[k] !== 'object') o[k] = {};
      o = o[k];
    }
    o[last] = value;
    return this;
  }

  // Resolve the binding profile for a system, falling back to 'default'
  bindingsFor(system, device) {
    const profiles = this.data.inputBindings || {};
    const base = profiles.default?.[device] || {};
    const sys = profiles[system]?.[device] || {};
    return { ...base, ...sys };
  }

  setBindings(system, device, map) {
    if (!this.data.inputBindings) this.data.inputBindings = {};
    if (!this.data.inputBindings[system]) this.data.inputBindings[system] = {};
    this.data.inputBindings[system][device] = { ...map };
    return this;
  }
}
