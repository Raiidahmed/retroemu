# retroemu: 0 → 1

### 1. Install dependencies
```bash
npm install
```
Pulls down the native SDL2 bindings, gamepad support, and the terminal renderer. (Cores are already built — no Emscripten needed.)

### 2. Make the `retroemu` command available globally
```bash
npm link
```
Symlinks this project so you can type `retroemu` from anywhere instead of `node bin/cli.js`. *(Optional.)*

### 3. Run a game
```bash
retroemu path/to/game.nes
```
The system (NES, SNES, Game Boy, etc.) is auto-detected from the file extension. ZIP files work too.

### 4. Useful runtime options
```bash
retroemu --frame-skip 1 game.snes      # render every frame (smoother, more CPU)
retroemu --save-dir ~/saves game.gb    # custom save directory
retroemu --pixel-mode symbols game.nes # force classic character art
retroemu --sharp game.nes              # perfectly square pixels (integer scaling)
```

In terminals with graphics support (Kitty, Ghostty, iTerm2, WezTerm), the game renders as a **real image** at native emulator quality — this is automatic. Everywhere else it falls back to character art.

### 5. In-game keys
| Key | Action |
|-----|--------|
| `F5` | Save state |
| `F7` | Load state |

SRAM/battery saves persist automatically.

---

### Reference commands
| Command | What it does |
|---------|--------------|
| `npm install` | Install dependencies |
| `npm link` | Install `retroemu` as a global command |
| `npm test` | Run the unit tests |
| `npm run lint` | Lint the source with ESLint |
| `npm run build:cores` | Rebuild all WASM cores from source (needs Emscripten — not required normally) |

**Requirements:** Node ≥ 22 and a truecolor terminal — iTerm2, Kitty, or Alacritty (not macOS Terminal.app).
