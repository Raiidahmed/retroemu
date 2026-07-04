# retroemu — project notes for Claude

Terminal-based libretro emulator (Node ≥22, ESM). Renders games in the terminal
via WASM cores + chafa, or a native SDL window. This file is the running debrief;
read it first, then the code.

## Running / verifying

- Launch: `node bin/cli.js [rom]` — no rom opens the ROM browser. Help: `--help`.
- Cores are prebuilt in `cores/`; no build step. `npm install` for deps.
- **Headless testing pattern** (used throughout): run in background, `sleep`, then
  `kill -INT`, capturing stdout to a file and grepping for escape sequences:
  ```
  (node bin/cli.js --video terminal --pixel-mode kitty --no-gamepad "roms/snes/<rom>" > /tmp/o.bin 2>/dev/null & PID=$!; sleep 3; kill -INT $PID; sleep 1; kill -9 $PID 2>/dev/null; wait $PID 2>/dev/null)
  ```
  Kitty image frames = count of `\x1b_Ga=T`; char-art = presence of `▀`; status
  line has `-> WxH`. `process.stdin/stdout.isTTY` is undefined when piped, so
  `--video auto` resolves to `terminal` and onboarding is skipped headlessly.
- `npm run lint` / `npm test` are broken upstream (no eslint config, no test dir);
  use `node --check <file>` for syntax and the boot pattern above for behavior.
- Prefer editing via `Edit`; several source files contain literal ``/regex
  escapes that are easier to patch with a small Python script (see git history of
  InputManager.js) — match exact bytes.

## User context (important)

- On **macOS**, primary terminal is now **Ghostty** (kitty graphics + kitty
  keyboard protocol). Also uses VS Code terminal and Termius (no graphics).
- Their real settings live at `~/.config/retroemu/settings.json` — tests that use
  the default config pick these up (e.g. `video.mode` may be `sdl`). Use a temp
  `XDG_CONFIG_HOME`/`XDG_STATE_HOME` for clean-slate tests.
- Prefers terminal-native UX, does not want the app stealing focus / showing in
  the Dock. Values honest reporting of what was and wasn't verified.

## Architecture

- `bin/cli.js` — entry: arg parse, terminal probe, onboarding, subsystem wiring,
  the event handlers (`emu:save/load/reset/menu/controls/crt/channel`), and the
  per-game launch lifecycle (`launchGame`, channel hot-swap, pause menu).
- `src/core/LibretroHost.js` — loads WASM core, drives `retro_run` loop; has
  `pause()`/`resume()` for the menu/channel flow.
- `src/core/SystemDetector.js` — extension→system/core map + names.
- `src/core/Library.js` — scans `romsDir` recursively → ordered **channel** list
  (every ROM across systems, numbered) with `step()`/`at()`/`indexOf()` for the
  channel switcher. The `systems()` grouping for the planned console main menu is
  NOT yet implemented (see `PLAN-mainmenu-and-logging.md`).
- `src/config/Settings.js` — JSON at `~/.config/retroemu/settings.json` (XDG
  aware, atomic write, defaults-merge). Schema keys: `firstRunComplete`,
  `romsDir`, `video.{mode,pixelMode,inline,sharp,maxSize,crt}`,
  `inputBindings.<system>.{keyboard,gamepad}` (fallback `default`),
  `hotkeys.{menu,channelUp,channelDown,channelUpPad,channelDownPad}`,
  `showControls`.
- `src/input/InputManager.js` — parses stdin (kitty keyboard protocol, queried
  with `CSI ?u`; only enabled if the terminal replies — never left on, which
  prevented the "keyboard broken after quit" bug). Data-driven bindings via
  `applyBindings(system)`. `awaitKey()`/`awaitGamepadButton()` for remap capture.
  Emits `ui:key` in UI mode (menus); `emu:*` hotkeys (F1 reset, F2 HUD, F3 CRT,
  F5/F7 state, `[`/`]` channel, ESC menu). SDL-window keys route to `ui:key` while
  a menu is open. `restoreKeyboard()` is idempotent teardown (pops kitty flags).
- `src/video/VideoOutput.js` — main-thread frame path. Converts framebuffer→RGBA,
  applies channel-number overlay, posts to worker (terminal) and/or SDL. Owns the
  **CRT-TV bezel** (`_chromeSeq` + `_panelInterior`: heavy "plastic casing"
  ┏━┓┃┗┛ with a title nameplate, a light inner "glass" frame ╭─╮│╰╯ so the
  screen looks recessed, and a bottom control panel — power LED/dials/speaker
  grille; thickness set by the module-level `BEZEL={x,top,bottom}` const, which
  `_writeFrame`/`_renderStatic`/the size-reservation math all read), **labels
  below** (`_labelLines`, compact horizontal, priority-ordered), **TV static**
  (`startStatic`/`stopStatic`/`_renderStatic`), `suspend()`/`resumeOutput()` (mute
  writes under a menu), `requestClear()` (wipe leftover menu text next frame),
  size cap (`maxCols/maxRows`, default 48x16), and the synchronized-update write
  protocol (`\x1b[?2026h…l`, kitty delete-all each frame).
- `src/video/videoWorker.js` — chafa-wasm worker. Symbol modes (`build_ansi`) and
  pixel modes (kitty/sixel/iterm via `canvas_print` + termInfo). Nearest-neighbor
  prescale to display res; **CRT shader** (`applyCrt`: scanlines + phosphor mask +
  brightness) applied to the prescaled buffer when `crt` is set. Terminal support
  detected via envp marshaled into WASM + `term_db_detect`.
- `src/video/termCaps.js` — `probeTerminal()` (cell size via XTWINOPS + sixel via
  DA1 + env graphics heuristics), run once before InputManager grabs stdin.
- `src/video/SDLRenderer.js` — native window (nearest scale, letterboxed).
- `src/ui/Menu.js` — ROM browser (Tab opens `configMenu`), pause menu, per-system
  controls remap, display-size picker, CRT toggle, onboarding wizard. All screens
  built on `_screen(draw,onKey)` driven by `ui:key`. `Menu.CONFIG` sentinel.
- `src/ui/Overlay.js` + `assets/font-vcr.json` — VCR_OSD_MONO alpha-bitmap atlas
  (generated offline by `scripts/gen-font-atlas.py`, needs Pillow) blitted for the
  channel-number overlay in real-pixel modes; plain text in char-art mode.
- `src/util/macBackground.js` — **imported first in cli.js**; sets
  `SDL_MAC_BACKGROUND_APP=1` before @kmamal/sdl loads so the process doesn't
  become a focus-stealing macOS Dock app (SDL is loaded for audio+gamepad even in
  terminal mode). Override with `SDL_MAC_BACKGROUND_APP=0`.
- `src/util/Logger.js` — file logger at `~/.config/retroemu/logs/retroemu.log`.
  `capture()` redirects `console.*` AND raw `process.stderr` writes to the file
  while rendering, so diagnostics (SaveManager "SRAM loaded…", core chatter) never
  corrupt the frame. Released on exit; fatal handlers log + print the log path.

## Gotchas / hard-won lessons

- Rendering writes to **stdout**; all diagnostics must avoid stdout AND (while
  rendering) stderr — hence the Logger. Don't reintroduce `console.log` in hot
  paths.
- Kitty payload length is content-independent (raw pixels base64) — compare
  bytes/hash, not length, when testing pixel effects.
- The menu is terminal-drawn even in SDL video mode; in SDL mode it appears in the
  terminal while the game is in the window (known rough edge — see plan for the
  in-window menu).
- `detectGraphicsEnv` (termCaps.js) forces graphics **off inside tmux/screen**
  (`$TMUX`/`TERM=screen*|tmux*`): the multiplexer leaks the outer terminal's env
  (e.g. `KITTY_WINDOW_ID`) but doesn't pass image protocols through, so trusting
  it corrupts the pane. Consistent fallback (SDL/char-art) instead — keeps
  behavior identical across terminals bar the video protocol itself.
- Core build scripts must be **cross-platform**: use
  `nproc || sysctl -n hw.ncpu || 4` for job count (macOS has no `nproc`), and
  `build-all-cores.sh` intentionally omits `set -e` so one bad core doesn't abort
  the batch (it prints a pass/fail summary and exits non-zero if any failed).
- `Date.now`/`Math.random` are fine here (normal Node); only forbidden in Workflow
  scripts.

## Feature status

Done: pixel-image modes (kitty/sixel/iterm) + auto/SDL fallback; kitty keyboard
protocol with adaptive fallback (fixes key-hold/run); inline mode; size cap
(48x16 default, config/onboarding/`--max-size`, `auto`); CRT bezel + title;
controls labels below (F2 toggle); per-system controller remap; ROM browser + Tab
config; pause menu (resume/save/load/reset/controls/setup/switch/quit); channel
switcher (`[`/`]`, gamepad) with VCR channel overlay + **TV static transition**
(labels kept, ~1200ms min); onboarding wizard; CRT shader (F3 / config / setup /
`--crt`); macOS background-app (no Dock/focus steal); file logger (no on-screen
diagnostic leaks); `requestClear` wipes leftover menu text on game start/resume.

## Future work (see plan files)

- `PLAN-mainmenu-and-logging.md`:
  - **Console-grouped main menu** — replace filesystem browser with a top level
    listing consoles (from `Library.systems()`) + a Settings entry; pick a console
    → its games. NOT yet implemented.
  - **Error logging** — Logger core is DONE (capture/redirect); TODO: `--debug`/
    `--log-level`/`--log-file` flags, level thresholds, on-screen error toast.
- `PLAN-menu-features.md` — the (implemented) menu/controls/onboarding/channels
  design, kept for reference.
- Known rough edge: render the menu **inside the SDL window** so SDL-mode users
  don't have the split terminal/window UX.
- CRT constants (`videoWorker.js` CRT_BOOST/MASK/SCAN) and static tuning
  (`_renderStatic`, `CHANNEL_STATIC_MS` in cli) are eyeballed — adjust to taste.

## Note

`git status` shows lots of uncommitted work (all the above) and untracked plan/
asset files. Nothing has been committed — the user hasn't asked to. `roms/` is
untracked and gitignored-ish; don't commit ROMs.
