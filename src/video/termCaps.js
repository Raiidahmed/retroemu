// Terminal capability detection. The query variant does a one-shot raw-mode
// read and fully releases stdin after, so it must run before InputManager
// attaches to stdin.

// Graphics-protocol support inferred from environment variables alone (no I/O).
// Sixel can't be detected this way — use probeTerminal()'s DA1 query for that.
export function detectGraphicsEnv(env = process.env) {
  const term = (env.TERM || '').toLowerCase();
  const prog = (env.TERM_PROGRAM || '').toLowerCase();
  // Terminal multiplexers (tmux/screen) don't reliably pass inline-image
  // protocols through and can corrupt the pane if we try. Their env vars also
  // leak the *outer* terminal's identity (e.g. KITTY_WINDOW_ID survives), which
  // would make us falsely claim graphics support. Treat a multiplexed session
  // as non-graphics so behavior stays consistent across terminals — it falls
  // back to the SDL window or character art, both of which always work.
  const multiplexed = !!env.TMUX || term.startsWith('screen') || term.startsWith('tmux');
  if (multiplexed) {
    return { kitty: false, iterm: false, sixel: false, any: false, multiplexed: true };
  }
  const kitty = !!env.KITTY_WINDOW_ID || term.includes('kitty') ||
    term.includes('ghostty') || prog === 'ghostty';
  const iterm = prog === 'iterm.app' || prog === 'wezterm' || prog === 'mintty';
  return { kitty, iterm, sixel: false, any: kitty || iterm, multiplexed: false };
}

// Combined probe: env heuristics + a DA1 query for sixel + the cell-size query,
// all in one raw-mode session. Resolves { cellW, cellH, graphics:{kitty,iterm,
// sixel,any} }. cellW/cellH are null if the terminal doesn't report them.
export function probeTerminal({ timeout = 200 } = {}) {
  const env = detectGraphicsEnv();
  return new Promise((resolve) => {
    if (!process.stdout.isTTY || !process.stdin.isTTY) {
      resolve({ cellW: null, cellH: null, graphics: env });
      return;
    }

    let buf = '';
    let done = false;
    const wasRaw = process.stdin.isRaw;
    let cellW = null, cellH = null;

    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      process.stdin.removeListener('data', onData);
      process.stdin.setRawMode(wasRaw);
      process.stdin.pause();
      // DA1 attributes: attribute "4" means sixel support. Skip it under a
      // multiplexer — DA1 reports the outer terminal, which we can't reach.
      const da1 = buf.match(/\x1b\[\?([0-9;]+)c/);
      const sixel = env.multiplexed ? false : (da1 ? da1[1].split(';').includes('4') : false);
      const graphics = { ...env, sixel, any: env.kitty || env.iterm || sixel };
      resolve({ cellW, cellH, graphics });
    };

    const parseCell = () => {
      const cell = buf.match(/\x1b\[6;(\d+);(\d+)t/);
      if (cell) {
        cellW = parseInt(cell[2], 10);
        cellH = parseInt(cell[1], 10);
        return;
      }
      const text = buf.match(/\x1b\[4;(\d+);(\d+)t/);
      if (text) {
        const cols = process.stdout.columns || 80;
        const rows = process.stdout.rows || 24;
        const w = Math.floor(parseInt(text[2], 10) / cols);
        const h = Math.floor(parseInt(text[1], 10) / rows);
        if (w > 0 && h > 0) { cellW = w; cellH = h; }
      }
    };

    const onData = (chunk) => {
      buf += chunk.toString('utf8');
      parseCell();
      // DA1 reply (ending in 'c') is emitted last, so treat it as the "all
      // responses in" signal and finish early.
      if (/\x1b\[\?[0-9;]+c/.test(buf)) finish();
    };

    const timer = setTimeout(finish, timeout);

    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on('data', onData);
    // cell size (16t/14t) then Primary Device Attributes (DA1) for sixel
    process.stdout.write('\x1b[16t\x1b[14t\x1b[c');
  });
}

// Back-compat thin wrapper: just the cell size.
export async function queryCellSize(opts) {
  const { cellW, cellH } = await probeTerminal(opts);
  return cellW && cellH ? { cellW, cellH } : null;
}
