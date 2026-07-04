# Plan: config menu, controller mapping, onboarding, channels

Status: **IMPLEMENTED** (all 5 features + foundation). Key modules added:
`src/config/Settings.js`, `src/core/Library.js`, `src/ui/Overlay.js`,
`scripts/gen-font-atlas.py` + `assets/font-vcr.json`; extended `src/ui/Menu.js`,
`src/input/InputManager.js`, `src/video/VideoOutput.js`, `src/video/termCaps.js`,
`bin/cli.js`.

## Context

This plan adds a set of front-end features to retroemu, modeled on the sibling
`emulator-system` project (one level up): in-menu controller remapping, always-on
button instructions, an SDL-window fallback for terminals without graphics support,
a first-run onboarding wizard, and an in-game channel switcher with the same
VCR_OSD_MONO font styling.

### Three findings that shape everything

1. **retroemu has zero settings persistence today** — nothing is saved between
   runs. All of this needs a new config store.
2. **`@kmamal/sdl` cannot render text/TTF at all** — it only blits pixel buffers.
   So the VCR_OSD_MONO font can only appear where we control actual pixels: the SDL
   window, or terminal pixel-modes (kitty/sixel/iterm). In character/symbol mode
   there is no way to use that font — the terminal owns the glyphs. This is the
   biggest constraint.
3. **A "channel" (from emulator-system) = a flat, ordered list of every ROM across
   all systems**, numbered 1..N, with hotkeys to jump next/prev while in-game. It
   shows the channel number as a pre-rendered PNG overlay (neon-green VCR font).
   retroemu already has the hot-swap plumbing (`launchGame()` + the "Switch Game"
   menu item) to reuse.

---

## New foundation (needed by everything)

**`src/config/Settings.js`** — JSON store at `~/.config/retroemu/settings.json`
(honor `$XDG_CONFIG_HOME`), atomic write + defaults-merge (mirrors emulator-system's
`get/save_settings`). Schema:

```jsonc
{
  "firstRunComplete": false,
  "romsDir": "~/roms",
  "video": { "mode": "auto", "pixelMode": "auto", "inline": false, "sharp": false },
  "inputBindings": {           // per-system, falling back to "default"
    "default": { "keyboard": {…}, "gamepad": {…} }
  },
  "hotkeys": { "menu": "esc", "channelUp": "]", "channelDown": "[",
               "channelUpPad": "r2", "channelDownPad": "l2" },
  "showControls": true
}
```

**`src/core/Library.js`** — scan `romsDir` recursively, group by `detectSystem()`
(reuse `SystemDetector` — it already maps every extension → system + name), produce
the ordered **channel list** `[{channel, system, systemName, romPath}]`. This is the
model for both the ROM browser and the channel switcher.

---

## Feature 1 — Controller mapping in the config menu

- Make bindings **data-driven**: `InputManager` reads the keyboard map and the
  W3C-gamepad → libretro map from `Settings` instead of the hardcoded
  `InputMap.js` / `keyMap`. Keep current values as the `"default"` profile.
- Add a **capture mode** to `InputManager`: `awaitBinding()` resolves on the next
  keypress (already parsed) or next newly-pressed gamepad button (poll
  `navigator.getGamepads()` for a rising edge — the technique emulator-system uses).
- Add menu screens to **`Menu.js`**: Settings → Controls → pick device
  (keyboard / detected gamepad) → button list → Enter captures → save per-system.
  Button sets come from a per-system table (like their `SYSTEM_BUTTONS`).
- Files: `InputManager.js`, `InputMap.js` (becomes defaults), `Menu.js`, `Settings.js`.

## Feature 2 — Button instructions outside inline mode

- Today `_legendSeq` only draws in inline mode. Extend `VideoOutput` to draw the
  legend in **the letterbox margin** in fullscreen/alt-screen: compute the image's
  cell footprint, place the legend in the empty cells to its right (or below if the
  image is wider than tall). Toggle with a key (**F2**) and persist `showControls`.
- Labels come from the active bindings, so remapped controls show correctly.
- Files: `VideoOutput.js`, `Settings.js`.

## Feature 3 — Default to SDL window on non-graphics macOS terminals

- New default **`--video auto`**. Add `detectGraphics()` to **`termCaps.js`**: env
  heuristics (KITTY / Ghostty / iTerm / WezTerm) **plus a DA1 query** (`ESC[c` →
  sixel = `;4`) alongside the existing cell-size query.
- Decision in `cli.js`: if a graphics protocol is available → terminal pixel-mode;
  else if on macOS with a display → open the **SDL window**; else (SSH / no display)
  → character-art. Wrap `createWindow` in try/catch to fall back if no display.
- Files: `termCaps.js`, `cli.js`, `VideoOutput.js`.

## Feature 4 — Channel switcher (with the VCR font)

- In-game hotkeys (`[` / `]` keyboard, L2/R2 or a shoulder combo on gamepad —
  configurable) call the existing hot-swap path to jump prev/next in the channel
  list, wrapping around.
- **Channel-number overlay in the VCR font**: since SDL/pixel modes are real pixels,
  blit the number into the framebuffer corner for ~3s (matching their fade). Because
  SDL has no text engine, add a tiny **bitmap-font blitter**: an offline script
  rasterizes VCR_OSD_MONO into `assets/font-vcr.png` + metrics JSON (one-time,
  mirrors their pre-rendered-PNG approach — **no new runtime dependency**). In
  symbol/character mode there is no font, so it degrades to a plain terminal-text
  channel indicator.
- Files: new `src/ui/Overlay.js` + `assets/` + generator script, `VideoOutput.js`,
  `cli.js`, `Library.js`.

## Feature 5 — First-run onboarding wizard

- On `firstRunComplete === false`, run a wizard (built from `Menu._screen`):
  1. pick / confirm **ROMs directory**,
  2. **terminal setup** — detect & show whether graphics / keyboard protocols work,
     recommend inline / pixel / SDL,
  3. **controls** — quick-map or accept defaults,
  4. finish → save + mark complete.
  Re-runnable from the menu as "Setup".
- Files: new `src/ui/Onboarding.js`, `cli.js`, `Settings.js`, `termCaps.js`.

---

## Suggested build order

Settings + Library → mapping (Feature 1) → legend (2) → SDL auto (3) →
channels + font (4) → onboarding (5, ties it together).

---

## Decisions (locked)

- **Font fallback**: channel overlay is **VCR-styled in SDL / pixel-image modes, and
  plain terminal text in character-art mode** (never skipped).
- **Font rendering**: **pre-rendered bitmap atlas** generated offline from the TTF
  (PNG atlas + metrics JSON); runtime blits it. No new runtime dependency.
- **Mapping scope**: **per-system** bindings with a `"default"` fallback (matches
  emulator-system).
- **Config location**: **`~/.config/retroemu/`** (honors `$XDG_CONFIG_HOME`).

---

## Reference: how emulator-system does it (for parity)

- **Channels**: `build_channel_entries()` numbers every ROM across systems in order;
  `_launch_channel_delta(±1)` wraps around and hot-launches. Hotkeys in
  `settings.json["hotkeys"]` (`channel_up_keyboard`, `channel_up_gamepad`, …).
- **Settings**: `config/settings.json`, atomic temp-file write, recursive
  defaults-merge so new keys don't break old saves.
- **Controller mapping**: `input_mappings[system][device]` with `SYSTEM_BUTTONS`
  per-console button lists and `DEFAULT_KEYBOARD` / `DEFAULT_GAMEPAD`. Capture via
  rising-edge poll. Global hotkeys (menu, channel up/down) kept separate from
  per-game bindings.
- **Font**: VCR_OSD_MONO used offline (`tools/gen_overlays.py`) to render channel
  number PNGs; RetroArch shows them as overlays. Python never loads the font at
  runtime — pre-rendered assets only.
- **Systems model**: `config/systems.json` = `{ key: { name, extensions, core } }`.
  retroemu's `SystemDetector.js` already carries the equivalent data.
