import WebSocket from 'ws';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execFileSync } from 'child_process';
import { scanAgentsMDChain, type AgentsMDEntry } from './agents-md-scanner.js';
import { execBash, execBashBackground, resolveBash, spawnCommand, type CommandResult } from './command-exec.js';
import { createLogger } from './log.js';
import { CONFIG_DIR } from './paths.js';
import { resolveClientToken, buildClientHeaders } from './auth-headers.js';
import { isOpenStream, openReverseStream } from './reverse-stream.js';
import { isOpenFileStream, openFileStream } from './file-stream.js';
import { resolveServerUrl } from './server-url.js';
import { detectGpuCount } from './gpu-detect.js';
import { listDirectory } from './dir-list.js';
import { computeSelfBundleHash, handleUpdateMessage, defaultRespawn } from './self-update.js';
import { ResultOutbox } from './result-outbox.js';
import type { ClientAction, ClientCapability, ClientFrame, CommandFrame, ServerFrame, UpdateFrame } from './protocol.js';

const log = createLogger('cortex-client');

// --- Help (must run before loadConfig() to avoid spurious config errors) ---

function getClientHelp(): string {
  return [
    'cortex-client — remote worker that connects to the Cortex agent server',
    '',
    'Usage: cortex-client',
    '',
    'cortex-client is a daemon-style worker that the agent-server starts.',
    'Configuration is read from',
    `  ${path.join(CONFIG_DIR, 'cortex-client.json')}`,
    'which is written by the server\'s bootstrap script (from agent-server/ in a',
    'source checkout: node --import tsx src/domain/remote/client-bootstrap.ts),',
    'by `cortex init` for a local desktop install, or by hand. There are no',
    'command-line flags beyond --help.',
    '',
    'Config schema (JSON):',
    '  {',
    '    "serverHost": "<agent-server host or LAN IP>",',
    '    "serverPort": 3002,',
    '    "serverUrl": "<optional wss:// or ws:// URL; replaces serverHost/serverPort>",',
    '    "deviceName": "<short device name>",',
    '    "clientToken": "<server CORTEX_CLIENT_TOKEN; env CORTEX_CLIENT_TOKEN overrides>"',
    '  }',
    '',
    'Behavior:',
    '  • Opens a WebSocket to CORTEX_SERVER_URL, else serverUrl, else ws://<serverHost>:<serverPort>.',
    '  • Receives bash/read/write/edit/glob/grep/list commands.',
    '  • Exits if the server rejects the handshake (e.g. device already connected).',
    '  • Reconnects automatically on transient disconnects.',
    '',
    'Options:',
    '  --help, -h    Show this help',
  ].join('\n');
}

if (process.argv.slice(2).some((a) => a === '--help' || a === '-h')) {
  process.stdout.write(`${getClientHelp()}\n`);
  process.exit(0);
}

// --- Config (read from cortex-client.json) ---

interface ClientConfig {
  serverUrl: string;
  deviceName: string;
  clientToken: string;
}

function loadConfig(): ClientConfig {
  const configPath = path.join(CONFIG_DIR, 'cortex-client.json');
  try {
    const raw = fs.readFileSync(configPath, 'utf8');
    const cfg = JSON.parse(raw);
    // serverHost is optional when a full serverUrl (or CORTEX_SERVER_URL) is given —
    // the tunnel route (wss://...) carries host implicitly.
    if (!cfg.serverHost && !cfg.serverUrl && !process.env.CORTEX_SERVER_URL) {
      throw new Error('Missing serverHost (or provide serverUrl / CORTEX_SERVER_URL)');
    }
    return {
      // Full WS URL (tunnel route). env CORTEX_SERVER_URL > config serverUrl > ws://host:port.
      serverUrl: resolveServerUrl(cfg, process.env),
      deviceName: cfg.deviceName || os.hostname(),
      // WS bearer token required by the agent-server gate; env overrides config (see auth-headers.ts).
      clientToken: resolveClientToken(cfg, process.env),
    };
  } catch (err) {
    log.error(`Failed to load config from ${configPath}: ${(err as Error).message}`);
    log.error('Expected format: {"serverHost":"...","serverPort":3002,"deviceName":"..."} or {"serverUrl":"wss://...","deviceName":"..."}');
    process.exit(1);
  }
}

const CONFIG = loadConfig();
const SERVER_URL = CONFIG.serverUrl;
const DEVICE_NAME = CONFIG.deviceName;
const CLIENT_TOKEN = CONFIG.clientToken;
const PLATFORM = process.platform;
const HEARTBEAT_INTERVAL_MS = 5000;
// Reported in hello; the server pushes a bundle update when this differs from its artifact.
const BUNDLE_HASH = computeSelfBundleHash();

// --- Utility functions ---

function detectEncoding(buffer: Buffer): BufferEncoding {
  if (buffer.length >= 2 && buffer[0] === 0xFF && buffer[1] === 0xFE) return 'utf16le';
  return 'utf8';
}

function detectLineEnding(content: string): '\r\n' | '\n' {
  const crlfCount = (content.match(/\r\n/g) || []).length;
  const lfOnly = content.replace(/\r\n/g, '').match(/\n/g);
  const lfCount = lfOnly ? lfOnly.length : 0;
  return crlfCount > lfCount ? '\r\n' : '\n';
}

function countWords(text: string): number {
  let count = 0;
  const english = text.match(/[a-zA-Z]+/g);
  if (english) count += english.length;
  const cjk = text.match(/[一-鿿㐀-䶿豈-﫿]/g);
  if (cjk) count += cjk.length;
  return count;
}

// --- Image detection ---

const IMAGE_SIGNATURES: Array<{ bytes: number[]; mimeType: string }> = [
  { bytes: [0xFF, 0xD8, 0xFF],             mimeType: 'image/jpeg' },
  { bytes: [0x89, 0x50, 0x4E, 0x47],       mimeType: 'image/png' },
  { bytes: [0x47, 0x49, 0x46, 0x38],       mimeType: 'image/gif' },
  { bytes: [0x52, 0x49, 0x46, 0x46],       mimeType: 'image/webp' },
  { bytes: [0x42, 0x4D],                   mimeType: 'image/bmp' },
];

function detectImageType(buffer: Buffer): string | null {
  for (const sig of IMAGE_SIGNATURES) {
    if (buffer.length < sig.bytes.length) continue;
    if (!sig.bytes.every((b, i) => buffer[i] === b)) continue;
    if (sig.mimeType === 'image/webp') {
      if (buffer.length >= 12 && buffer.slice(8, 12).toString('ascii') === 'WEBP') {
        return 'image/webp';
      }
      continue;
    }
    return sig.mimeType;
  }
  return null;
}

function extractImageDimensions(buf: Buffer, mime: string): { width: number; height: number } | null {
  try {
    if (mime === 'image/png' && buf.length >= 24) {
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    }
    if (mime === 'image/gif' && buf.length >= 10) {
      return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
    }
    if (mime === 'image/bmp' && buf.length >= 26) {
      return { width: buf.readInt32LE(18), height: Math.abs(buf.readInt32LE(22)) };
    }
    if (mime === 'image/webp' && buf.length >= 30) {
      if (buf.slice(12, 16).toString('ascii') === 'VP8 ' && buf.length >= 30) {
        return { width: buf.readUInt16LE(26) & 0x3FFF, height: buf.readUInt16LE(28) & 0x3FFF };
      }
      if (buf.slice(12, 17).toString('ascii') === 'VP8L' && buf.length >= 25) {
        const bits = buf.readUInt32LE(21);
        return { width: (bits & 0x3FFF) + 1, height: ((bits >> 14) & 0x3FFF) + 1 };
      }
    }
    if (mime === 'image/jpeg') {
      let offset = 2;
      while (offset < buf.length - 9) {
        if (buf[offset] !== 0xFF) break;
        const marker = buf[offset + 1];
        if (marker === 0xC0 || marker === 0xC2) {
          return { width: buf.readUInt16BE(offset + 7), height: buf.readUInt16BE(offset + 5) };
        }
        const segLen = buf.readUInt16BE(offset + 2);
        offset += 2 + segLen;
      }
    }
  } catch {}
  return null;
}

// --- Capabilities detection ---

function detectCapabilities(): ClientCapability[] {
  // `file-stream` is a protocol capability, not a probed binary: it tells the server this client
  // is new enough to answer `file.stat` + `open-file-stream`, so the server can fail with a clear
  // message on an old client instead of timing out waiting for a callback that never comes.
  // `fs-list` is the same kind of protocol capability: this client answers the `list` action.
  const caps: ClientCapability[] = ['file-stream', 'fs-list'];
  try {
    execFileSync('rg', ['--version'], { timeout: 5000, stdio: 'pipe', windowsHide: true });
    caps.push('rg');
  } catch {}
  return caps;
}

// --- Tool: Read ---

const MAX_READ_WORDS = 25_000;
const DEFAULT_READ_LINES = 2000;
const MAX_READ_FILE_SIZE = 10 * 1024 * 1024; // 10MB

function normalizePath(p: string): string {
  if (PLATFORM !== 'win32') return p;
  const m = p.match(/^\/([A-Za-z])\/(.*)/);
  if (m) return `${m[1].toUpperCase()}:\\${m[2].replace(/\//g, '\\')}`;
  return p;
}

// The wire property stays `cortexMDs` on purpose. Devices self-update asynchronously, nothing
// validates this field, and a rename would fail silently during the skew window — an old client
// would keep sending `cortexMDs` to a new server and injection would just stop, with no error.
function safeScanAgentsMDs(filePath: string): AgentsMDEntry[] {
  try {
    return scanAgentsMDChain(filePath);
  } catch {
    return [];
  }
}

function handleRead(params: any): { content?: string; error?: string; image?: { data: string; mimeType: string; width?: number; height?: number; originalSize: number }; pdf?: { data: string; originalSize: number }; cortexMDs?: AgentsMDEntry[] } {
  try {
    const filePath = normalizePath(params.file_path);
    if (!path.isAbsolute(filePath)) {
      return { error: 'file_path must be absolute' };
    }
    if (!fs.existsSync(filePath)) {
      return { error: `File not found: ${filePath}` };
    }
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) {
      return { error: `Not a file: ${filePath}` };
    }
    if (stat.size > MAX_READ_FILE_SIZE) {
      return { error: `File too large (${(stat.size / 1024 / 1024).toFixed(1)}MB, max 10MB). Use offset and limit for range reading.` };
    }

    const rawBuf = fs.readFileSync(filePath);

    const cortexMDs = safeScanAgentsMDs(filePath);

    const imageType = detectImageType(rawBuf);
    if (imageType) {
      const dims = extractImageDimensions(rawBuf, imageType);
      return {
        image: {
          data: rawBuf.toString('base64'),
          mimeType: imageType,
          ...(dims ? { width: dims.width, height: dims.height } : {}),
          originalSize: rawBuf.length,
        },
        cortexMDs,
      };
    }

    if (rawBuf.length >= 4 && rawBuf[0] === 0x25 && rawBuf[1] === 0x50 && rawBuf[2] === 0x44 && rawBuf[3] === 0x46) {
      return { pdf: { data: rawBuf.toString('base64'), originalSize: rawBuf.length }, cortexMDs };
    }

    const encoding = detectEncoding(rawBuf);
    const content = rawBuf.toString(encoding);
    const lines = content.split('\n');

    const offset = params.offset || 0;
    const limit = params.limit || DEFAULT_READ_LINES;
    const sliced = lines.slice(offset, offset + limit);
    const numbered = sliced.map((line: string, i: number) => `${offset + i + 1}\t${line}`).join('\n');

    const wordCount = countWords(numbered);
    if (wordCount > MAX_READ_WORDS) {
      const suggestedLimit = Math.max(1, Math.floor(limit * (MAX_READ_WORDS / wordCount) * 0.9));
      return {
        error: `File content too large (~${wordCount} words, limit is ${MAX_READ_WORDS}). ` +
               `Use offset and limit for range reading. Total lines: ${lines.length}. ` +
               `Suggested: limit=${suggestedLimit} to stay within bounds.`,
      };
    }

    return { content: numbered, cortexMDs };
  } catch (err) {
    return { error: (err as Error).message };
  }
}

// --- Tool: File stat (transfer probe) ---

/**
 * Metadata-only probe used before a file transfer (`send_file device=…`). It exists so path and
 * size failures are reported through the ordinary command round trip — with a real error message —
 * rather than as a mysteriously aborted stream. Deliberately not size-capped here: the cap belongs
 * to the caller, which knows what it intends to do with the bytes.
 */
function handleFileStat(params: any): { size?: number; name?: string; mtimeMs?: number; error?: string } {
  try {
    const filePath = normalizePath(params.file_path);
    if (!path.isAbsolute(filePath)) {
      return { error: 'file_path must be absolute' };
    }
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) {
      return { error: `Not a file: ${filePath}` };
    }
    return { size: stat.size, name: path.basename(filePath), mtimeMs: stat.mtimeMs };
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e.code === 'ENOENT') return { error: `File not found: ${params.file_path}` };
    return { error: e.message };
  }
}

// --- Tool: Write ---

interface FileMutationResult {
  success?: boolean;
  error?: string;
  cortexMDs?: AgentsMDEntry[];
}

function handleWrite(params: any): FileMutationResult {
  try {
    const filePath = normalizePath(params.file_path);
    if (!path.isAbsolute(filePath)) {
      return { error: 'file_path must be absolute' };
    }

    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });

    let content: string = params.content;

    if (fs.existsSync(filePath)) {
      try {
        const existing = fs.readFileSync(filePath, 'utf8');
        const lineEnding = detectLineEnding(existing);
        if (lineEnding === '\r\n') {
          content = content.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n');
        }
      } catch {}
    }

    fs.writeFileSync(filePath, content, 'utf8');
    return {
      success: true,
      cortexMDs: safeScanAgentsMDs(filePath),
    };
  } catch (err) {
    return { error: (err as Error).message };
  }
}

// --- Tool: Edit ---

function handleEdit(params: any): FileMutationResult {
  try {
    const filePath = normalizePath(params.file_path);
    if (!path.isAbsolute(filePath)) {
      return { error: 'file_path must be absolute' };
    }

    const rawBuf = fs.readFileSync(filePath);
    const encoding = detectEncoding(rawBuf);
    const rawContent = rawBuf.toString(encoding);
    const originalLineEnding = detectLineEnding(rawContent);

    const content = rawContent.replace(/\r\n/g, '\n');
    const oldStr = (params.old_string || '').replace(/\r\n/g, '\n');
    const newStr = (params.new_string || '').replace(/\r\n/g, '\n');

    if (!oldStr) {
      return { error: 'old_string is required' };
    }

    const buildResult = (): FileMutationResult => ({
      success: true,
      cortexMDs: safeScanAgentsMDs(filePath),
    });

    if (params.replace_all) {
      if (!content.includes(oldStr)) {
        return { error: 'old_string not found in file' };
      }
      const result = content.split(oldStr).join(newStr);
      const final = originalLineEnding === '\r\n' ? result.replace(/\n/g, '\r\n') : result;
      fs.writeFileSync(filePath, final, encoding);
      return buildResult();
    }

    const firstIdx = content.indexOf(oldStr);
    if (firstIdx === -1) {
      return { error: 'old_string not found in file' };
    }
    const secondIdx = content.indexOf(oldStr, firstIdx + 1);
    if (secondIdx !== -1) {
      return { error: 'old_string is not unique in file (found at least 2 occurrences). Provide more context to make it unique, or use replace_all.' };
    }

    const result = content.replace(oldStr, () => newStr);
    const final = originalLineEnding === '\r\n' ? result.replace(/\n/g, '\r\n') : result;
    fs.writeFileSync(filePath, final, encoding);
    return buildResult();
  } catch (err) {
    return { error: (err as Error).message };
  }
}

// --- Tool: Glob ---

const GLOB_MAX_RESULTS = 500;
const VCS_DIRS = new Set(['.git', '.svn', '.hg', 'node_modules', '__pycache__', '.tox', '.mypy_cache']);

async function handleGlob(params: any): Promise<{ files?: string[]; truncated?: boolean; error?: string }> {
  try {
    const pattern = params.pattern;
    const cwd = normalizePath(params.path || (PLATFORM === 'win32' ? 'C:\\' : process.cwd()));

    if (!fs.existsSync(cwd)) {
      return { error: `Directory not found: ${cwd}` };
    }

    const shell = resolveBash('bash');
    if (!shell) return { files: [], truncated: false };
    const limit = GLOB_MAX_RESULTS + 1;
    const result = await spawnCommand(shell, [
      '-c',
      `shopt -s globstar nullglob 2>/dev/null; cd -- "$1" 2>/dev/null || exit 1; i=0; for f in $2; do echo "$f"; i=$((i+1)); [ $i -ge ${limit} ] && break; done`,
      '--',
      cwd,
      pattern,
    ], 30000);

    return formatGlobResult(result, cwd);
  } catch (err) {
    return { error: (err as Error).message };
  }
}

function formatGlobResult(result: CommandResult, cwd: string): { files: string[]; truncated: boolean } {
  if (result.exitCode !== 0 && !result.stdout.trim()) {
    return { files: [], truncated: false };
  }
  let files = result.stdout.trim().split('\n').filter(Boolean);
  const truncated = files.length > GLOB_MAX_RESULTS;
  if (truncated) files = files.slice(0, GLOB_MAX_RESULTS);
  files = files.map(f => path.isAbsolute(f) ? f : path.resolve(cwd, f));
  files = files.filter(f => {
    const parts = path.relative(cwd, f).split(path.sep);
    return !parts.some(p => VCS_DIRS.has(p));
  });
  return { files, truncated };
}

// --- Tool: Grep ---

const GREP_VCS_EXCLUDES = ['.git', '.svn', '.hg', 'node_modules', '__pycache__'];

function buildRgArgs(params: any): string[] {
  const args: string[] = [];
  const mode = params.output_mode || 'files_with_matches';

  if (mode === 'files_with_matches') {
    args.push('-l');
  } else if (mode === 'count') {
    args.push('-c');
  } else {
    if (params['-n'] !== false) args.push('-n');
    if (params['-A'] != null) args.push('-A', String(params['-A']));
    if (params['-B'] != null) args.push('-B', String(params['-B']));
    const ctx = params['-C'] ?? params.context;
    if (ctx != null) args.push('-C', String(ctx));
  }

  if (params['-i']) args.push('-i');
  if (params.multiline) args.push('-U', '--multiline-dotall');
  if (params.glob) args.push('--glob', params.glob);
  if (params.type) args.push('--type', params.type);

  for (const dir of GREP_VCS_EXCLUDES) {
    args.push('--glob', `!${dir}`);
  }

  args.push('--max-columns', '500');
  args.push('--', params.pattern);

  if (params.path) args.push(normalizePath(params.path));

  return args;
}

async function handleGrepFallback(params: any): Promise<{ output: string }> {
  const args: string[] = ['-rn'];
  const mode = params.output_mode || 'files_with_matches';

  if (mode === 'files_with_matches') args.push('-l');
  else if (mode === 'count') args.push('-c');
  if (params['-i']) args.push('-i');

  args.push('--', params.pattern);
  args.push(normalizePath(params.path || '.'));

  const result = await spawnCommand('grep', args, 30000);
  return { output: result.stdout };
}

async function handleGrep(params: any): Promise<{ output?: string; error?: string }> {
  try {
    const rgArgs = buildRgArgs(params);
    const result = await spawnCommand('rg', rgArgs, 30000);

    if (result.exitCode === 127 || result.stderr.includes('not found')) {
      return handleGrepFallback(params);
    }

    if (result.exitCode === 2) {
      return { error: result.stderr.trim() || 'grep search error' };
    }

    let output = result.stdout;

    const headLimit = params.head_limit === 0 ? Infinity : (params.head_limit ?? 250);
    const offset = params.offset ?? 0;

    if (output && (offset > 0 || headLimit < Infinity)) {
      const lines = output.split('\n');
      const sliced = lines.slice(offset, offset + headLimit);
      const remaining = lines.length - offset - sliced.length;
      output = sliced.join('\n');
      if (remaining > 0) {
        output += `\n[... ${remaining} more entries, use offset to paginate]`;
      }
    }

    return { output: output || '' };
  } catch (err) {
    return { error: (err as Error).message };
  }
}

// --- Command dispatcher ---

type CommandOutcome = Pick<Extract<ClientFrame, { type: 'result' }>, 'success' | 'data' | 'error'>;

/** A tool result that reports failure as `{ error }`, shaped for the result frame. */
function settle(result: { error?: string }): CommandOutcome {
  return result.error ? { success: false, error: result.error } : { success: true, data: result };
}

/** Matches the server's `remote_bash` cap. */
const MAX_BASH_TIMEOUT_MS = 30 * 60_000;

async function handleBashCommand(params: any): Promise<CommandOutcome> {
  if (params.run_in_background) {
    const { pid } = execBashBackground(params.command);
    return {
      success: true,
      data: { stdout: `Background process started with PID ${pid}`, stderr: '', exitCode: 0 },
    };
  }
  const timeout = Math.min(params.timeout || 120000, MAX_BASH_TIMEOUT_MS);
  return { success: true, data: await execBash(params.command, timeout) };
}

const COMMAND_HANDLERS: Record<ClientAction, (params: any) => Promise<CommandOutcome>> = {
  bash: handleBashCommand,
  read: async (params) => settle(handleRead(params)),
  'file.stat': async (params) => settle(handleFileStat(params)),
  write: async (params) => settle(handleWrite(params)),
  edit: async (params) => settle(handleEdit(params)),
  glob: async (params) => settle(await handleGlob(params)),
  grep: async (params) => settle(await handleGrep(params)),
  list: async (params) => ({ success: true, data: await listDirectory(params) }),
};

async function handleCommand(action: string, params: any): Promise<CommandOutcome> {
  if (!Object.hasOwn(COMMAND_HANDLERS, action)) return { success: false, error: `Unknown action: ${action}` };
  return COMMAND_HANDLERS[action as ClientAction](params);
}

// --- WebSocket connection ---

let ws: WebSocket | null = null;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
let reconnectDelay = 1000;
const MAX_RECONNECT_DELAY = 30000;
/**
 * A connect whose upgrade never answers is abandoned after this long. Without it, a connect into a
 * stale tunnel listener can hang for the whole TCP retransmission timeout, about 15 minutes.
 */
const HANDSHAKE_TIMEOUT_MS = 15_000;
const outbox = new ResultOutbox();

function sendFrame(socket: WebSocket | null, frame: ClientFrame): void {
  if (socket && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(frame));
}

async function runCommand(frame: CommandFrame): Promise<void> {
  log.info(`Executing ${frame.action}: ${JSON.stringify(frame.params).substring(0, 100)}`);
  outbox.begin(frame.commandId);
  let outcome: CommandOutcome;
  try {
    outcome = await handleCommand(frame.action, frame.params || {});
  } catch (err) {
    outcome = { success: false, error: (err as Error).message };
  }
  // Whatever socket is open now: the one the command came in on may have dropped meanwhile.
  outbox.deliver({ type: 'result', commandId: frame.commandId, ...outcome }, ws);
}

function applyUpdate(frame: UpdateFrame): void {
  const currentWs = ws;
  handleUpdateMessage(frame, {
    sendResult: (ok, error) => sendFrame(currentWs, {
      type: 'update-result',
      updateId: frame.updateId,
      device: DEVICE_NAME,
      hash: frame.hash,
      ok,
      ...(error ? { error } : {}),
    }),
    closeWs: () => { try { currentWs?.close(1000, 'self-update'); } catch {} },
    respawn: defaultRespawn,
    exit: (code) => process.exit(code),
  });
}

function connect() {
  const url = SERVER_URL;
  const headers = buildClientHeaders(CLIENT_TOKEN);
  log.info(`Connecting to ${url} as "${DEVICE_NAME}" (${PLATFORM})${headers ? ' [token]' : ' [no-token]'}...`);

  const socket = new WebSocket(url, { ...(headers ? { headers } : {}), handshakeTimeout: HANDSHAKE_TIMEOUT_MS });
  ws = socket;

  ws.on('open', () => {
    log.info(`Connected to server`);
    reconnectDelay = 1000;

    const capabilities = detectCapabilities();
    // null = could not probe; the server keeps its configured gpuCount instead of zeroing it.
    const gpuCount = detectGpuCount();
    sendFrame(ws, {
      type: 'hello',
      device: DEVICE_NAME,
      platform: PLATFORM,
      capabilities,
      gpuCount,
      bundleHash: BUNDLE_HASH,
      pid: process.pid,
      inflight: outbox.pendingIds(),
    });
    outbox.flush(socket);

    if (heartbeatTimer) clearInterval(heartbeatTimer);
    heartbeatTimer = setInterval(() => {
      sendFrame(ws, { type: 'heartbeat', device: DEVICE_NAME, timestamp: Date.now() });
    }, HEARTBEAT_INTERVAL_MS);
  });

  ws.on('message', async (raw) => {
    let msg: unknown;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }

    if (isOpenStream(msg)) {
      // Byte transport, not a command: it gets its own socket and never touches the result path.
      openReverseStream(msg, { controlUrl: SERVER_URL, headers: buildClientHeaders(CLIENT_TOKEN) });
      return;
    }

    if (isOpenFileStream(msg)) {
      // Same reasoning as open-stream: file bytes ride their own socket, so a large transfer never
      // blocks commands and never has to be base64'd through the control channel.
      openFileStream(msg, {
        controlUrl: SERVER_URL,
        headers: buildClientHeaders(CLIENT_TOKEN),
        normalizePath,
      });
      return;
    }

    const frame = msg as ServerFrame | null;
    if (frame?.type === 'update') {
      applyUpdate(frame);
      return;
    }

    if (frame?.type === 'command' && frame.commandId) {
      await runCommand(frame);
    }
  });

  ws.on('close', (code, reason) => {
    log.info(`Disconnected (code=${code}, reason=${reason?.toString() || 'none'})`);
    outbox.socketClosed(socket);
    cleanup();
    if (code === 4002 || code === 4005) {
      const rejection = code === 4005 ? 'unknown device' : 'device already connected';
      log.info(`Server rejected connection (${rejection}). Exiting.`);
      process.exit(1);
    }
    scheduleReconnect();
  });

  ws.on('error', (err) => {
    log.error(`WebSocket error: ${err.message}`);
  });
}

function cleanup() {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
  ws = null;
}

function scheduleReconnect() {
  log.info(`Reconnecting in ${reconnectDelay / 1000}s...`);
  setTimeout(() => {
    reconnectDelay = Math.min(reconnectDelay * 2, MAX_RECONNECT_DELAY);
    connect();
  }, reconnectDelay);
}

// --- Graceful shutdown ---

function shutdown() {
  log.info('Shutting down...');
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  if (ws) {
    try { ws.close(1000, 'Client shutting down'); } catch {}
  }
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// --- Start ---

log.info(`Starting: device="${DEVICE_NAME}", platform="${PLATFORM}", server=${SERVER_URL}`);
connect();
