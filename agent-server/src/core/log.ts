import fs from 'node:fs';
import path from 'node:path';
import { LOGS_DIR } from './paths.js';
import { isDebugMode } from './debug-mode.js';

// Prevent EPIPE/SIGPIPE from killing the process when stderr/stdout is a broken
// pipe (e.g. terminal closed, journald restart, parent process exited).
// Without these listeners, Node throws EPIPE on write → if that write happens
// inside an uncaughtException handler, it causes a re-entrant crash loop that
// fills the log file and the disk.
process.stderr.on('error', () => {});
process.stdout.on('error', () => {});

// ── Config ──────────────────────────────────────────────
const RETENTION_DAYS = 14;
const MAX_FILE_SIZE = 100 * 1024 * 1024; // 100 MB — rotate when exceeded
const MAX_ROTATED_FILES = 2;            // keep up to .1.log, .2.log

type Level = 'INFO' | 'WARN' | 'ERROR' | 'DEBUG';

export interface ProcessLogPolicy {
  consoleToStderr: boolean;
  files: boolean;
  console?: boolean;
}

let processLogPolicy: ProcessLogPolicy = {
  consoleToStderr: false,
  files: true,
  console: true,
};

export function setProcessLogPolicy(policy: ProcessLogPolicy): () => void {
  const previous = processLogPolicy;
  processLogPolicy = policy;
  return () => { processLogPolicy = previous; };
}

export interface Logger {
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
  debug(...args: unknown[]): void;
}

// ── File sink (daily rotation) ──────────────────────────
let currentDate = '';
let stream: fs.WriteStream | null = null;
let lastCleanup = '';
/** The day the file sink failed; logging to file resumes with the next day's file. */
let failedDate = '';

function dateTag(): string {
  const d = new Date();
  return [
    d.getFullYear(),
    String(d.getMonth() + 1).padStart(2, '0'),
    String(d.getDate()).padStart(2, '0'),
  ].join('');
}

/** A failed write (a full disk) arrives later as an 'error' event, which would crash the process
 *  if nothing listened. The file sink stays off for the rest of the day instead. */
function openLogFile(file: string): fs.WriteStream {
  const opened = fs.createWriteStream(file, { flags: 'a' });
  opened.on('error', () => {
    failedDate = currentDate;
    if (stream === opened) stream = null;
    opened.destroy();
  });
  return opened;
}

function getStream(): fs.WriteStream | null {
  const tag = dateTag();
  if (failedDate === tag) return null;
  if (tag !== currentDate || !stream) {
    stream?.end();
    fs.mkdirSync(LOGS_DIR, { recursive: true });
    currentDate = tag;
    stream = openLogFile(path.join(LOGS_DIR, `server-${tag}.log`));
    // attempt cleanup at most once per calendar day
    if (lastCleanup !== tag) {
      lastCleanup = tag;
      cleanOldLogs();
    }
  }

  // Size-based rotation: if current file exceeds MAX_FILE_SIZE,
  // rotate it and open a fresh one (same date tag).
  if (stream.bytesWritten >= MAX_FILE_SIZE) {
    stream.end();
    stream = rotateLogFile(tag);
  }

  return stream;
}

/** Rotate the current day's log file: server-YYYYMMDD.log → .1.log → .2.log.
 *  Opens a fresh server-YYYYMMDD.log and returns the new stream. */
function rotateLogFile(tag: string): fs.WriteStream {
  const base = path.join(LOGS_DIR, `server-${tag}`);
  // Shift existing rotations: .1.log → .2.log (drop older if any)
  for (let i = MAX_ROTATED_FILES; i >= 1; i--) {
    const oldPath = `${base}.${i}.log`;
    const newPath = `${base}.${i + 1}.log`;
    try {
      if (i === MAX_ROTATED_FILES) {
        try { fs.unlinkSync(newPath); } catch { /* doesn't exist */ }
      }
      fs.renameSync(oldPath, newPath);
    } catch { /* file may not exist */ }
  }
  // Rotate current to .1.log
  try { fs.renameSync(`${base}.log`, `${base}.1.log`); } catch { /* ignore */ }
  // Open fresh log
  return openLogFile(`${base}.log`);
}

function cleanOldLogs(): void {
  try {
    const cutoff = Date.now() - RETENTION_DAYS * 86_400_000;
    for (const f of fs.readdirSync(LOGS_DIR)) {
      const m = f.match(/^server-(\d{4})(\d{2})(\d{2})\.log$/);
      if (!m) continue;
      const fileDate = new Date(+m[1], +m[2] - 1, +m[3]).getTime();
      if (fileDate < cutoff) {
        fs.unlinkSync(path.join(LOGS_DIR, f));
      }
    }
  } catch {
    // best-effort cleanup — don't crash on permission errors etc.
  }
}

// ── Formatting ──────────────────────────────────────────
function formatArg(a: unknown): string {
  if (a instanceof Error) return a.stack || a.message;
  if (typeof a === 'object' && a !== null) {
    try { return JSON.stringify(a); } catch { return String(a); }
  }
  return String(a);
}

// ── Error sink ──────────────────────────────────────────
/** Observer of every `log.error` call (the telemetry error digest). Set once by the app. */
export type ErrorLogSink = (module: string, args: unknown[]) => void;
let errorSink: ErrorLogSink | null = null;
let inErrorSink = false;

export function setErrorLogSink(sink: ErrorLogSink | null): void {
  errorSink = sink;
}

function notifyErrorSink(mod: string, args: unknown[]): void {
  if (!errorSink || inErrorSink) return;
  inErrorSink = true;
  try { errorSink(mod, args); } catch { /* an observer never breaks logging */ } finally {
    inErrorSink = false;
  }
}

// ── Core write ──────────────────────────────────────────
function writeConsole(level: Level, prefix: string, args: unknown[]): void {
  if (processLogPolicy.consoleToStderr) return console.error(prefix, ...args);
  if (level === 'ERROR') return console.error(prefix, ...args);
  if (level === 'WARN') return console.warn(prefix, ...args);
  if (level === 'DEBUG') return console.debug(prefix, ...args);
  console.log(prefix, ...args);
}

function write(level: Level, mod: string, args: unknown[]): void {
  const ts = new Date().toLocaleTimeString('en-GB', { hour12: false });
  const prefix = `[${mod} ${ts}]`;
  if (processLogPolicy.console !== false) {
    try { writeConsole(level, prefix, args); }
    catch { /* stderr/stdout may be a broken pipe */ }
  }
  if (!processLogPolicy.files) return;
  const line = `${prefix} ${level} ${args.map(formatArg).join(' ')}\n`;
  try { getStream()?.write(line); } catch { /* don't crash on write failure */ }
}

// ── Factory ─────────────────────────────────────────────
export function createLogger(mod: string): Logger {
  return {
    info:  (...args) => write('INFO', mod, args),
    warn:  (...args) => write('WARN', mod, args),
    error: (...args) => { write('ERROR', mod, args); notifyErrorSink(mod, args); },
    debug: (...args) => { if (isDebugMode()) write('DEBUG', mod, args); },
  };
}

// Flush on process exit
process.on('exit', () => { stream?.end(); });
