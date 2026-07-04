import { appendFileSync, mkdirSync, statSync, renameSync } from 'fs';
import { homedir } from 'os';
import { join, dirname } from 'path';

// File logger. While rendering to the terminal, diagnostic output (console.*
// and direct process.stderr writes from SaveManager/cores/libraries) would
// scribble over the game frame — so capture() redirects all of it here instead.
// The renderer writes to process.stdout, which is left untouched.
//
// Levels: debug < info < warn < error. Only messages at or above the current
// threshold are written; raw captured stderr (core chatter) is always kept so
// it never leaks onto the frame regardless of verbosity.
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

function defaultLogDir() {
  const base = process.env.XDG_STATE_HOME || join(homedir(), '.config');
  return join(base, 'retroemu', 'logs');
}

export class Logger {
  constructor({ level = 'info', file = null } = {}) {
    this.level = LEVELS[level] ?? LEVELS.info;
    this.path = file || join(defaultLogDir(), 'retroemu.log');
    this.lastError = null; // most recent error message, for the crash path
    this.captured = false;
    this._orig = null;
    this._ensureDir();
    this._rotate();
  }

  setLevel(name) {
    const l = LEVELS[String(name).toLowerCase()];
    if (l) this.level = l;
    return this;
  }

  setFile(path) {
    if (!path) return this;
    this.path = path;
    this._ensureDir();
    this._rotate();
    return this;
  }

  _ensureDir() {
    try { mkdirSync(dirname(this.path), { recursive: true }); } catch { /* best effort */ }
  }

  // Cap growth: roll to a single .1 backup past ~1 MB.
  _rotate() {
    try {
      const st = statSync(this.path);
      if (st.size > 1_000_000) renameSync(this.path, this.path + '.1');
    } catch { /* no file yet / unwritable */ }
  }

  _fmt(a) {
    if (a instanceof Error) return a.stack || `${a.name}: ${a.message}`;
    if (typeof a === 'string') return a;
    try { return JSON.stringify(a); } catch { return String(a); }
  }

  _line(levelName, args) {
    const weight = LEVELS[levelName.toLowerCase()] ?? LEVELS.info;
    if (weight < this.level) return;
    const msg = args.map((a) => this._fmt(a)).join(' ');
    try {
      appendFileSync(this.path, `${new Date().toISOString()} ${levelName.padEnd(5)} ${msg}\n`);
    } catch { /* ignore */ }
  }

  debug(...a) { this._line('DEBUG', a); }
  info(...a) { this._line('INFO', a); }
  warn(...a) { this._line('WARN', a); }
  error(...a) {
    this.lastError = a.map((x) => this._fmt(x)).join(' ');
    this._line('ERROR', a);
  }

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
    // Kept unconditionally (not level-gated) so they never corrupt the frame.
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
