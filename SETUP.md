# retroemu: 0 → 1

A cold-start guide: from a fresh machine to a game running in your terminal.
If you just want the short version, do steps **2 → 5 → 7** — the rest is for
getting the *best* picture, rebuilding cores, or troubleshooting.

---

### 0. Prerequisites

| Need | Why | Check |
|------|-----|-------|
| **Node.js ≥ 22** | ES modules + worker threads | `node --version` |
| **git** | cloning (and building cores) | `git --version` |
| **A terminal** | see step 1 for which one | — |
| **ROM files** | the games themselves (not shipped) | see step 4 |

Building cores from source additionally needs the **Emscripten SDK** — but you
almost certainly don't need that (cores are prebuilt, see step 3).

---

### 1. Pick a terminal (this decides your picture quality)

retroemu renders one of three ways, in descending order of quality:

1. **Real pixel images** — sharp, native-quality video, drawn directly in the
   terminal. Requires a terminal that speaks a graphics protocol (kitty, sixel,
   or iTerm).
2. **Native SDL window** — a separate game window (auto-used on macOS when the
   terminal has no graphics support). Doesn't steal focus / show in the Dock.
3. **Character art** — truecolor half-block / braille art. Works *everywhere*,
   including over SSH, but it's the chunkiest look.

**If you're in a "normal" terminal** (macOS **Terminal.app**, the default
GNOME Terminal, VS Code's integrated terminal, most SSH sessions, Termius…),
you'll land on SDL-window or character-art mode. To get real in-terminal
pixel graphics, install one of these graphics-capable terminals and run
retroemu from it:

| Terminal | Protocol | Install (macOS) | Install (Linux) |
|----------|----------|-----------------|-----------------|
| **[Ghostty](https://ghostty.org)** *(recommended)* | kitty | `brew install --cask ghostty` | [ghostty.org/download](https://ghostty.org/download) |
| **[kitty](https://sw.kovidgoyal.net/kitty/)** | kitty | `brew install --cask kitty` | `curl -L https://sw.kovidgoyal.net/kitty/installer.sh \| sh /dev/stdin` |
| **[WezTerm](https://wezterm.org)** | kitty/sixel | `brew install --cask wezterm` | [wezterm.org/install](https://wezterm.org/install/linux.html) |
| **[iTerm2](https://iterm2.com)** | iTerm | `brew install --cask iterm2` | (macOS only) |

You don't *have* to switch — retroemu auto-detects what your terminal supports
and picks the best available mode. Switching terminals just unlocks the best
one. You can also force a mode later with `--video` / `--pixel-mode` (step 8).

> **Truecolor** is assumed either way. macOS Terminal.app is the one common
> terminal without it — prefer any of the above.

---

### 2. Install dependencies
```bash
npm install
```
Pulls down the native SDL2 bindings (audio + gamepad), the terminal renderer,
and the chafa image-to-ANSI worker. **Cores are already built — no Emscripten
needed** (see step 3 if you want to rebuild them).

---

### 3. Cores (prebuilt — and how to build them yourself)

Each system runs a **libretro core** compiled to WebAssembly. They live as
`cores/{name}_libretro.js` + `.wasm` pairs and are **committed prebuilt**, so
normally there is nothing to do here — the right core loads automatically from
the ROM's file extension.

**You only need to build cores if** you're adding a new core, upgrading one, or
a `.wasm` is missing/corrupt.

Building needs the Emscripten SDK once:
```bash
git clone https://github.com/emscripten-core/emsdk.git
cd emsdk && ./emsdk install latest && ./emsdk activate latest
source ./emsdk_env.sh          # adds emcc/emmake to PATH for this shell
```

Then, from the retroemu repo:
```bash
npm run build:cores            # build every core (slow: clones + compiles each)
bash scripts/cores/snes9x.sh   # build a single core (one script per core)
```
Each per-core script under `scripts/cores/` calls `build-core.sh` with that
core's git repo; the build clones it, compiles with `emmake`, and links a WASM
module into `cores/`. (`npm run build:core` is the underlying helper and needs
`<core-name> <git-repo-url>` — use the per-core scripts instead.)

**Memory allocation:** cores are linked with a WASM heap that starts at **32 MB**
and grows on demand to a **256 MB** ceiling
(`ALLOW_MEMORY_GROWTH`, `INITIAL_MEMORY=32MiB`, `MAXIMUM_MEMORY=256MiB`), plus
`ALLOW_TABLE_GROWTH` so JS callbacks can be registered at runtime. That range
covers every supported system; only touch it in `scripts/build-core.sh` if a new
core needs more (e.g. a large disc-based system). If a core dies with an
out-of-memory error, raise `MAXIMUM_MEMORY` there and rebuild that core.

---

### 4. Get some ROMs

retroemu ships **no games** — point it at ROM files you own. Any supported
extension works (`.nes`, `.sfc`, `.gb`, `.gba`, `.md`, …), and `.zip` archives
are extracted automatically. Put them anywhere; a common layout is:
```
~/roms/nes/…    ~/roms/snes/…    ~/roms/gb/…
```
Systems are detected by extension, so subfolders are optional — one big folder
works too. Set your ROMs folder in the setup wizard (step 6) or later in the
config menu; it's saved to `~/.config/retroemu/settings.json` and powers both
the ROM browser and the channel switcher.

---

### 5. Make the `retroemu` command available (optional)
```bash
npm link
```
Symlinks the project so you can type `retroemu` from anywhere instead of
`node bin/cli.js`. Skip it and just use `node bin/cli.js` if you prefer.

---

### 6. First run → the setup wizard

Launch with **no ROM** to open the browser; on the very first run a short
**setup wizard** walks you through:

1. **ROMs folder** — where your games live (step 4),
2. **Display** — it probes your terminal and recommends a mode (pixel / SDL /
   character art) and window size,
3. **Controls** — accept the keyboard/gamepad defaults or remap them.

```bash
retroemu                 # or: node bin/cli.js
```
It's re-runnable any time from the in-game menu → **Setup**. Everything is saved
to `~/.config/retroemu/settings.json`.

---

### 7. Run a game
```bash
retroemu path/to/game.nes
retroemu path/to/game.zip           # ZIP is extracted automatically
```
The system (NES, SNES, Game Boy, …) is auto-detected from the extension.

---

### 8. Useful runtime options
```bash
retroemu --video sdl game.gba          # force the native window
retroemu --pixel-mode kitty game.snes  # force a graphics protocol
retroemu --pixel-mode symbols game.nes # force classic character art
retroemu --crt game.nes                # CRT shader (scanlines + phosphor)
retroemu --sharp game.nes              # perfectly square pixels (integer scale)
retroemu --max-size auto game.md       # fill the terminal (default cap 48x16)
retroemu --save-dir ~/saves game.gb    # custom save directory
```
Full list: `retroemu --help`.

---

### 9. In-game keys

| Key | Action | | Key | Action |
|-----|--------|-|-----|--------|
| Arrows | D-Pad | | `F1` | Reset |
| `Z` / `X` | B / A | | `F2` | Toggle on-screen controls |
| `A` / `S` | Y / X | | `F3` | Toggle CRT shader |
| Enter | Start | | `F5` / `F7` | Save / load state |
| Shift | Select | | `[` / `]` | Previous / next channel |
| `ESC` | Pause menu | | `Ctrl+C` | Quit immediately |

The pause menu (**ESC**) has Resume, Save/Load, Reset, Controls, Setup, Switch
Game, and Quit. SRAM/battery saves persist automatically. Gamepads (2100+
controllers) are detected automatically.

---

### Troubleshooting

| Symptom | Fix |
|---------|-----|
| Chunky/blocky video | Your terminal has no graphics protocol — use a terminal from step 1, or on macOS let it fall back to the SDL window (`--video sdl`). |
| Colors look washed out (esp. Atari) | `--contrast 1.5` |
| Keyboard "stuck" after quitting | Shouldn't happen (teardown is idempotent); if it does, run `reset` in the shell. Report it — see the log below. |
| Something crashed / core won't load | Check the log at `~/.config/retroemu/logs/retroemu.log` (path is also printed on crash). |
| `retroemu: command not found` | You skipped `npm link` — use `node bin/cli.js` instead. |
| Wrong terminal cell size / squished image | `--cell-size 10x20` (override auto-detection). |

---

### Reference commands
| Command | What it does |
|---------|--------------|
| `npm install` | Install dependencies |
| `npm link` | Install `retroemu` as a global command |
| `npm run build:cores` | Rebuild **all** WASM cores from source (needs Emscripten) |
| `bash scripts/cores/<name>.sh` | Rebuild a **single** core (e.g. `snes9x.sh`) |
| `npm test` | Run the unit tests |
| `npm run lint` | Lint the source with ESLint |

**Requirements:** Node ≥ 22 and a truecolor terminal. For real in-terminal
pixel graphics, use a graphics-capable terminal (Ghostty / kitty / WezTerm /
iTerm2 — step 1); otherwise retroemu uses an SDL window (macOS) or character art.
</content>
</invoke>
