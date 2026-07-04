# Plan: console-grouped main menu + error logging

Status: **IMPLEMENTED.** Part 1 (console main menu): `Library.systems()` +
`Menu.mainMenu`/`systemGames` + a "Browse folders…" fallback row, wired into
`bin/cli.js` (`pickGame()` replaces the no-ROM start loop and pause-menu Switch
Game; library rescans after the setup wizard changes `romsDir`). Part 2 (error
logging): level thresholds + `--debug`/`--log-level`/`--log-file`/`RETROEMU_LOG`,
1 MB rotation, startup-context line, worker-error capture with stack, and an
on-screen `showToast` for in-game errors. Original design notes kept below.

## Context

Two follow-ups after the menu/config work:

1. Replace the filesystem-style ROM browser with a **console-grouped main menu** —
   a top level that simply lists consoles (auto-sorted from one main ROM
   directory), plus a settings entry. Picking a console lists its games.
2. Add **structured error logging** to a file, because in alt-screen / pixel /
   SDL modes `console.error` is invisible or corrupts the display, making crashes
   and worker failures hard to diagnose.

---

## Part 1 — Console-grouped main menu

### Idea

Today `Menu.browse()` walks the filesystem. Instead, the main menu becomes:

```
retroemu

  Super Nintendo            (91)
  Nintendo Entertainment…   (12)
  Game Boy Advance          (7)
  ─────────────
  ⚙  Settings

  Enter open · ESC quit
```

Selecting a console lists that console's games (title-sorted, type-to-filter,
Enter to launch). Selecting Settings opens the existing `configMenu()`. ROMs are
**auto-sorted by detected system** from a single `romsDir` scanned recursively —
no need for per-console subfolders (though they still work, since grouping is by
detected system, not folder).

### Implementation

- **`src/core/Library.js`** — add `systems()` returning grouped, sorted data:
  `[{ system, systemName, count, games: [{channel, title, romPath}] }]`. The
  flat `channels` list stays as-is (the channel switcher still spans everything).
- **`src/ui/Menu.js`** — two new screens built on the existing `_pick`/`_screen`:
  - `mainMenu(library)` → lists consoles (with counts) + a Settings row + (if the
    library is empty) a hint pointing at Setup. Returns `{ system }`,
    `Menu.CONFIG`, or null (quit).
  - `systemGames(systemEntry)` → title-sorted list for one console with
    type-to-filter; Enter returns a romPath, Backspace/ESC goes back to consoles.
  - Keep `browse()` as-is for now (still used by nothing once the main menu lands,
    or kept as a hidden "browse folders" fallback — decision below).
- **`bin/cli.js`** — replace the no-ROM start loop and the pause-menu "Switch
  Game" action to use `mainMenu` → `systemGames` instead of `browse`. The
  `Menu.CONFIG` handling already exists; reuse `openConfigMenu()`.
- Empty-library UX: if `library.length === 0`, main menu shows only Settings +
  a line like "No ROMs found in <romsDir> — open Settings → Setup to change it."

### Open decisions

- Keep the old folder `browse()` reachable (e.g. a "Browse folders…" row in the
  main menu) or remove it entirely? Recommendation: keep it as a row, low cost.
- Sort consoles by game count (most-played-friendly) or alphabetically?
  Recommendation: by count descending, then name.
- Show a game count badge and/or the current channel number per game?
  Recommendation: count on the console row; channel number optional on the game row.

---

## Part 2 — Error logging

**Partially implemented** (2026-07): `src/util/Logger.js` exists and `bin/cli.js`
uses it. When rendering to the terminal it calls `logger.capture()`, which
redirects `console.*` **and** direct `process.stderr` writes (SaveManager's
"SRAM loaded…", core/library chatter) into `~/.config/retroemu/logs/retroemu.log`
so they can't corrupt the frame. Fatal handlers (`uncaughtException`,
`unhandledRejection`, startup catch) log + release + print the log path. Still
TODO from the design below: `--debug`/`--log-level`/`--log-file` flags, level
thresholds, on-screen transient for errors, size-rotation tuning.

### Original design

### Problem

`console.error` currently goes to stderr, which in alt-screen/pixel/SDL modes is
either hidden or scribbles over the frame. Worker-thread failures, core load
errors, SDL issues, and menu/channel errors are easy to miss. We need a durable,
timestamped log and clean fatal-error handling that restores the terminal first.

### Implementation

- **`src/util/Logger.js`** — a small singleton:
  - Writes to `~/.config/retroemu/logs/retroemu.log` (honor `$XDG_STATE_HOME` if
    set; create dir on first write). Simple size-cap rotation (e.g. rename to
    `.1` past ~1 MB) to bound growth.
  - Levels `error | warn | info | debug`, each line
    `<ISO timestamp> <level> <msg> <optional JSON context>`. Default threshold
    `info`; `--debug` or `RETROEMU_LOG=debug` lowers it; `--log-level <lvl>`.
  - `error()` also stashes the last error for the crash path.
  - Startup line records context once: version, platform, TERM/TERM_PROGRAM,
    resolved video mode, pixel mode, ROM/system.
- **Wire fatal handlers in `bin/cli.js`** (extend the existing
  `uncaughtException` handler, add `unhandledRejection`): restore the terminal
  (alt-screen off, cursor on, pop kitty flags via `inputManager.restoreKeyboard`,
  kitty image delete), THEN log the error and print one concise stderr line with
  the log path — never dump a raw stack over a corrupted screen.
- **Replace scattered `console.error`** with `logger.*`:
  `LibretroHost` (core load / env failures), `VideoOutput` (SDL fallback, worker
  errors), `bin/cli.js` (menu/channel/onboarding errors, ROM load).
- **Worker errors**: `videoWorker.js` already posts `{type:'error'}`; include the
  stack. `VideoOutput` forwards these to the logger instead of `console.error`.
  Also log the Worker `'error'` event.
- **`--log-file <path>`** override, and print the log location in `--help` and on
  crash so the user knows where to look.

### Open decisions

- Log location: `~/.config/retroemu/logs/` (next to settings) vs
  `$XDG_STATE_HOME/retroemu/`. Recommendation: `~/.config/retroemu/logs/` for
  discoverability alongside settings.
- Rotation: single capped file vs per-run files. Recommendation: single capped
  file with one `.1` backup (simple, bounded).
- Also mirror `warn`/`error` to an on-screen transient (status line / overlay) so
  the user sees something happened without leaving the game? Recommendation: yes
  for `error` only, brief and non-blocking.

---

## Suggested order

Logging first (it makes everything else easier to debug), then the main menu.
Both are additive and don't disturb the channel switcher or the just-fixed menu.
