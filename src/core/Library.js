import { readdirSync, statSync } from 'fs';
import { join, extname, basename } from 'path';
import { detectSystem, getSupportedExtensions } from './SystemDetector.js';

// Scans a ROMs directory into a flat, ordered "channel" list — every playable
// ROM across all systems, numbered 1..N. This is the model shared by the ROM
// browser and the in-game channel switcher (next/prev jumps through it).

const ROM_EXTS = new Set([...getSupportedExtensions(), '.zip']);

// Recursively collect ROM files under dir (bounded depth to avoid pathological
// trees). Returns absolute paths.
function collectRoms(dir, depth = 0, out = []) {
  if (depth > 6) return out;
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of names) {
    if (name.startsWith('.')) continue;
    const full = join(dir, name);
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      collectRoms(full, depth + 1, out);
    } else if (ROM_EXTS.has(extname(name).toLowerCase())) {
      out.push(full);
    }
  }
  return out;
}

export class Library {
  constructor(romsDir) {
    this.romsDir = romsDir;
    this.channels = [];
    this.scan();
  }

  // Build the ordered channel list: grouped by system name, sorted by title
  // within each group, then numbered sequentially across the whole set.
  scan() {
    const roms = collectRoms(this.romsDir);
    const items = roms.map((romPath) => {
      const sys = detectSystem(romPath);
      return {
        romPath,
        title: basename(romPath, extname(romPath)),
        system: sys?.system || 'unknown',
        systemName: sys?.systemName || 'Unknown',
      };
    });

    // .zip resolves to whatever's inside at load time; keep it under its own
    // apparent system 'unknown' only if the extension itself isn't recognized.
    items.sort((a, b) =>
      a.systemName.localeCompare(b.systemName) || a.title.localeCompare(b.title));

    this.channels = items.map((it, i) => ({ channel: i + 1, ...it }));
    return this.channels;
  }

  get length() {
    return this.channels.length;
  }

  // Find the channel index for a ROM path (or -1)
  indexOf(romPath) {
    return this.channels.findIndex((c) => c.romPath === romPath);
  }

  // The channel `delta` steps from `romPath`, wrapping around. Returns the
  // channel entry, or null if the library is empty.
  step(romPath, delta) {
    if (this.channels.length === 0) return null;
    let idx = this.indexOf(romPath);
    if (idx === -1) idx = delta < 0 ? 0 : -1;
    const next = (idx + delta + this.channels.length) % this.channels.length;
    return this.channels[next];
  }

  at(channelNumber) {
    return this.channels[channelNumber - 1] || null;
  }

  // Group the channel list by detected system for the console main menu:
  // [{ system, systemName, count, games: [{channel, title, romPath}] }].
  // Games within a group stay title-sorted (channels are already sorted by
  // systemName then title); groups are ordered by game count desc, then name.
  systems() {
    const groups = new Map();
    for (const c of this.channels) {
      let g = groups.get(c.system);
      if (!g) {
        g = { system: c.system, systemName: c.systemName, games: [] };
        groups.set(c.system, g);
      }
      g.games.push({ channel: c.channel, title: c.title, romPath: c.romPath });
    }
    const out = [...groups.values()].map((g) => ({ ...g, count: g.games.length }));
    out.sort((a, b) => b.count - a.count || a.systemName.localeCompare(b.systemName));
    return out;
  }
}
