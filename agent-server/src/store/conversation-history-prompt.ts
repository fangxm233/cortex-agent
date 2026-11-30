import { createReadStream, promises as fs } from 'fs';
import { createInterface } from 'node:readline';
import { parseRawEvent } from './conversation-history-reader.js';
import type { LineSpan, RawEvent } from './conversation-history-repo.js';

// A DEBUG session records the exact adapter prompt of every user turn. The resident transcript
// model keeps only where each one sits in the file; these read one back when it is asked for.

/** The adapter prompt a user line or its DEBUG sidecar line carries. */
function promptOf(event: RawEvent | null): string | null {
  if (event?.type !== 'user' && event?.type !== 'debug-user-prompt') return null;
  return typeof event.agentMessage === 'string' ? event.agentMessage : null;
}

/** The prompt on the line at `at`; null when that line is not a prompt line (the file moved). */
export async function readPromptAt(filePath: string, at: LineSpan): Promise<string | null> {
  let handle: fs.FileHandle | null = null;
  try {
    handle = await fs.open(filePath, 'r');
    const buffer = Buffer.alloc(at.bytes);
    const { bytesRead } = await handle.read(buffer, 0, at.bytes, at.offset);
    return promptOf(parseRawEvent(buffer.toString('utf8', 0, bytesRead)));
  } catch {
    return null;
  } finally {
    await handle?.close();
  }
}

/** The fold's own rule, from the whole file: the last prompt recorded between turn `turnIndex`'s
 *  user line and the next one. */
export async function scanPrompt(filePath: string, turnIndex: number): Promise<string | null> {
  const stream = createReadStream(filePath, { encoding: 'utf8' });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  let users = -1;
  let found: string | null = null;
  try {
    for await (const line of lines) {
      const event = parseRawEvent(line);
      if (event?.type === 'user') users += 1;
      if (users > turnIndex) break;
      if (users === turnIndex) found = promptOf(event) ?? found;
    }
  } catch {
    return null;
  } finally {
    lines.close();
    stream.destroy();
  }
  return found;
}
