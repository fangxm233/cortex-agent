import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentToolResult, BashToolDetails, TruncationResult } from '@earendil-works/pi-coding-agent';
import { WORKSPACE_DIR } from '@core/paths.js';
import type { PiSdkModule } from '@core/pi-sdk.js';

// PI's bash hands the model up to 50KB of output inline, and every later step re-reads it. Claude
// Code keeps a large output out of the context: it saves the output to a file and shows a short
// preview with the path. This does the same for PI's bash; smaller outputs pass through untouched.

type BashDefinition = ReturnType<PiSdkModule['createBashToolDefinition']>;
type BashResult = AgentToolResult<BashToolDetails | undefined>;

/** Claude Code parity: a bash output longer than this many characters is saved to a file. */
export const BASH_OUTPUT_CAP_CHARS = 30_000;
const EDGE_CHARS = 1024;
const SAFE_NAME = /^[A-Za-z0-9_-]+$/;

/** Where a session's large bash outputs are saved: its outputs area, which goes with the session.
 *  A run without a usable session id falls back to a shared temp directory. */
export function bashOutputDir(env: NodeJS.ProcessEnv): string {
  const sessionId = env.CORTEX_SESSION_ID;
  if (!sessionId || !SAFE_NAME.test(sessionId)) return path.join(os.tmpdir(), 'cortex-bash-output');
  return path.join(WORKSPACE_DIR, 'outputs', sessionId, 'tool-results');
}

/** The complete output on disk and the edges the preview shows. */
interface SavedOutput {
  file: string;
  head: string;
  tail: string;
  bytes: number;
  lines: number;
}

function headOf(text: string): string {
  const head = text.slice(0, EDGE_CHARS);
  const cut = head.lastIndexOf('\n');
  return cut > EDGE_CHARS / 2 ? head.slice(0, cut) : head;
}

function tailOf(text: string): string {
  const tail = text.slice(-EDGE_CHARS);
  const cut = tail.indexOf('\n');
  return cut >= 0 && cut < EDGE_CHARS / 2 ? tail.slice(cut + 1) : tail;
}

/** Save a tool's complete text output as `<dir>/<toolCallId>.txt`, for a tool that shows the model
 *  only part of it. Shared by bash and web_fetch. */
export async function saveToolOutput(text: string, dir: string, toolCallId: string): Promise<string> {
  return (await saveText(text, dir, toolCallId)).file;
}

async function saveText(text: string, dir: string, toolCallId: string): Promise<SavedOutput> {
  const file = path.join(dir, `${toolCallId.replace(/[^A-Za-z0-9_-]/g, '_')}.txt`);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(file, text);
  return { file, head: headOf(text), tail: tailOf(text), bytes: Buffer.byteLength(text), lines: text.split('\n').length };
}

async function readHead(file: string): Promise<string> {
  const handle = await fs.open(file, 'r');
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(EDGE_CHARS), 0, EDGE_CHARS, 0);
    return buffer.toString('utf8', 0, bytesRead);
  } finally {
    await handle.close();
  }
}

/** PI's text without the `[Showing lines … Full output: <file>]` notice the preview replaces. */
function withoutPiNotice(text: string, file: string): string {
  const marker = `Full output: ${file}]`;
  const end = text.lastIndexOf(marker);
  const start = end < 0 ? -1 : text.lastIndexOf('\n\n[Showing ', end);
  return start < 0 ? text : text.slice(0, start) + text.slice(end + marker.length);
}

/** PI kept only the tail and wrote the whole output to its own file: preview that file instead. */
async function reusePiFile(text: string, file: string, truncation: TruncationResult | undefined): Promise<SavedOutput> {
  const head = headOf(await readHead(file));
  const tail = tailOf(withoutPiNotice(text, file));
  const bytes = truncation?.totalBytes ?? (await fs.stat(file)).size;
  return { file, head, tail, bytes, lines: truncation?.totalLines ?? 0 };
}

function previewText(saved: SavedOutput): string {
  const size = `${(saved.bytes / 1024).toFixed(1)}KB, ${saved.lines.toLocaleString('en-US')} lines`;
  return [
    `Output too large (${size}). Full output saved to: ${saved.file}`,
    '', 'Preview (first 1KB):', saved.head, '...', '', 'Last 1KB:', saved.tail,
  ].join('\n');
}

/** Replace the text blocks with one preview block where the first stood; other content stays. */
function withPreview<T extends BashResult>(result: T, preview: string): T {
  const firstText = result.content.findIndex(block => block.type === 'text');
  const content = result.content.flatMap((block, index): BashResult['content'] => {
    if (block.type !== 'text') return [block];
    return index === firstText ? [{ type: 'text', text: preview }] : [];
  });
  return { ...result, content };
}

/** A bash result whose text exceeds the cap, with that text saved to a file (or PI's full-output
 *  file reused) and shown as a head-and-tail preview. Details, structured content, the error flag
 *  and non-text content are kept. A result that cannot be saved is returned as it was. */
export async function capBashResult<T extends BashResult>(result: T, dir: string, toolCallId: string): Promise<T> {
  const text = result.content.map(block => (block.type === 'text' ? block.text : '')).join('');
  if (text.length <= BASH_OUTPUT_CAP_CHARS) return result;
  const piFile = result.details?.fullOutputPath;
  try {
    const saved = piFile
      ? await reusePiFile(text, piFile, result.details?.truncation)
      : await saveText(text, dir, toolCallId);
    return withPreview(result, previewText(saved));
  } catch {
    return result;
  }
}

/** PI's bash with large outputs saved under `dir` instead of returned inline. */
export function withOutputCap(base: BashDefinition, dir: string): BashDefinition {
  return {
    ...base,
    execute: async (toolCallId, params, signal, onUpdate, ctx) =>
      capBashResult(await base.execute(toolCallId, params, signal, onUpdate, ctx), dir, toolCallId),
  };
}
