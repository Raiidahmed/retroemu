import { appendFileSync, mkdirSync, statSync, renameSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';

// File logger. While rendering to the terminal, diagnostic output (console.*
// and direct process.stderr writes from SaveManager/cores/libraries) would
// scribble over the game frame — so capture() redirects all of it here instead.
// The renderer writes to process.stdout, which is left untouched.
function logDir() {
  const base = process.env.XDG_STATE_HOME || join(homedir(), '.config');
  return join(base, 'retroemu', 'logs');
}

export class Logger {
  constructor() {
    this.dir = logDir();
    this.path = join(this.dir, 'retroemu.log');
    this.captured = false;
    this._orig = null;
    try {
      mkdirSync(this.dir, { recursive: true });
      const st = statSync(this.path);
      if (st.size > 1_000_000) renameSync(this.path, this.path + '.1'); // cap growth
    } catch { /* first run / unwritable — best effort */ }
  }

  _line(level, args) {
    const msg = args.map((a) => (typeof a === 'string' ? a : (() => {
      try { return JSON.stringify(a); } catch { return String(a); }
    })())).join(' ');
    try { appendFileSync(this.path, `${new Date().toISOString()} ${level} ${msg}\n`); } catch { /* ignore */ }
  }

  info(...a) { this._line('INFO', a); }
  warn(...a) { this._line('WARN', a); }
  error(...a) { this._line('ERROR', a); }
  debug(...a) { this._line('DEBUG', a); }

  // Redirect console.* and process.stderr writes into the log file. Idempotent.
  capture() {
    if (this.captured) return;
    this.captured = true;
    this._orig = {
      log: console.log, info: console.info, warn: console.warn,
      error: console.error, debug: console.debug,
      stderr: process.stderr.write.bind(process.stderr),
    };
    console.log = (...a) => this._line('INFO', a);
    console.info = (...a) => this._line('INFO', a);
    console.warn = (...a) => this._line('WARN', a);
    console.error = (...a) => this._line('ERROR', a);
    console.debug = (...a) => this._line('DEBUG', a);
    // Diagnostics that bypass console (SaveManager, native cores) also go here.
    process.stderr.write = (chunk, enc, cb) => {
      try { appendFileSync(this.path, typeof chunk === 'string' ? chunk : chunk.toString()); } catch { /* ignore */ }
      const done = typeof enc === 'function' ? enc : cb;
      if (done) done();
      return true;
    };
  }

  release() {
    if (!this.captured || !this._orig) return;
    this.captured = false;
    console.log = this._orig.log;
    console.info = this._orig.info;
    console.warn = this._orig.warn;
    console.error = this._orig.error;
    console.debug = this._orig.debug;
    process.stderr.write = this._orig.stderr;
  }
}
