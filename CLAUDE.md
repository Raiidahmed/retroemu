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
  channel switcher, plus `systems()` → per-console groups
  (`[{system,systemName,count,games:[{channel,title,romPath}]}]`, count desc) that
  back the console main menu.
- `src/config/Settings.js` — JSON at `~/.config/retroemu/settings.json` (XDG
  aware, atomic write, defaults-merge). Schema keys: `firstRunComplete`,
  `romsDir`, `video.{mode,pixelMode,inline,sharp,maxSize,crt}`,
  `inputBindings.<system>.{keyboard,gamepad}` (fallback `default`),
  `hotkeys.{menu,channelUp,channelDown,channelUpPad,channelDownPad}`,
  `saveStates.{autoSave,autoLoad}` (continue-state automation, default on),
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
  `_writeFrame`/`_renderStatic`/the size-reservation math all read), a **centered
  controls table below** (`_labelLines`/`_labelRowCount`: pre-formatted
  Action/Keyboard/Gamepad rows from `setControlsLegend`, centered under the box,
  dynamic height capped so the game keeps ≥`MIN_GAME_ROWS`; built in cli's
  `refreshLegend` from live bindings + hotkeys, gamepad labels positional),
  **TV static**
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
- `src/ui/Menu.js` — **console main menu** (`mainMenu(library)`: consoles from
  `Library.systems()` + Settings + Browse rows; returns a system entry,
  `Menu.CONFIG`, `Menu.BROWSE`, or null) → `systemGames(entry)` (title list,
  type-to-filter), plus the ROM browser (Tab opens `configMenu`), pause menu,
  per-system controls remap, display-size picker, CRT toggle, onboarding wizard.
  All screens built on `_screen(draw,onKey)` driven by `ui:key`. `Menu.CONFIG`/
  `Menu.BROWSE` sentinels.
- `src/ui/Overlay.js` + `assets/font-vcr.json` — VCR_OSD_MONO alpha-bitmap atlas
  (generated offline by `scripts/gen-font-atlas.py`, needs Pillow) blitted for the
  channel-number overlay in real-pixel modes; plain text in char-art mode.
- `src/util/macBackground.js` — **imported first in cli.js**; sets
  `SDL_MAC_BACKGROUND_APP=1` before @kmamal/sdl loads so the process doesn't
  become a focus-stealing macOS Dock app (SDL is loaded for audio+gamepad even in
  terminal mode). Override with `SDL_MAC_BACKGROUND_APP=0`.
- `src/util/Logger.js` — file logger at `~/.config/retroemu/logs/retroemu.log`
  (XDG_STATE_HOME aware). Level threshold (`debug<info<warn<error`, default info;
  `setLevel`/`setFile`; CLI `--debug`/`--log-level`/`--log-file`, `RETROEMU_LOG`
  env), ISO+level line format, 1 MB → `.1` rotation, `lastError` for the crash
  path. `capture()` redirects `console.*` AND raw `process.stderr` writes to the
  file while rendering, so diagnostics (SaveManager "SRAM loaded…", core chatter)
  never corrupt the frame (raw stderr kept unconditionally). Released on exit;
  fatal handlers log + print the log path. VideoOutput takes the logger and routes
  SDL-fallback/worker errors to it; in-game errors also flash `showToast()` in the
  status line.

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
(48x16 default, config/onboarding/`--max-size`, `auto`); CRT-TV bezel + title;
**centered controls table** below (Action/Keyboard/Gamepad, per-console, covers
channel + hotkeys, gamepad positional labels; F2 toggle); **continue-state
automation** (auto-save/load on channel switch + quit via a dedicated `auto`
slot, two config toggles; cold-start Resume/Restart prompt); per-system
controller remap; ROM browser + Tab
config; pause menu (resume/save/load/reset/controls/setup/switch/quit); channel
switcher (`[`/`]`, gamepad) with VCR channel overlay + **TV static transition**
(labels kept, ~300ms min); onboarding wizard; CRT shader (F3 / config / setup /
`--crt`); macOS background-app (no Dock/focus steal); **console-grouped main
menu** (`mainMenu`→`systemGames`, Browse-folders fallback, rescan after setup);
**error logging** (levels + `--debug`/`--log-level`/`--log-file`/`RETROEMU_LOG`,
rotation, startup context, worker-error capture, on-screen `showToast`);
`requestClear` wipes leftover menu text on game start/resume.

## Future work (see plan files)

- Both plan files (`PLAN-menu-features.md`, `PLAN-mainmenu-and-logging.md`) are
  now **implemented**; kept for reference/rationale.
- Known rough edge: render the menu **inside the SDL window** so SDL-mode users
  don't have the split terminal/window UX.
- CRT constants (`videoWorker.js` CRT_BOOST/MASK/SCAN) and static tuning
  (`_renderStatic`, `CHANNEL_STATIC_MS` in cli) are eyeballed — adjust to taste.

## Note

`git status` shows lots of uncommitted work (all the above) and untracked plan/
asset files. Nothing has been committed — the user hasn't asked to. `roms/` is
untracked and gitignored-ish; don't commit ROMs.
