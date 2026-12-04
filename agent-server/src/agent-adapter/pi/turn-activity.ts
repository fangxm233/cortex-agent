import type { PiRawEvent } from './runtime.js';

/**
 * What a PI turn was last doing, for the turn-idle watchdog's error. The summary carries only PI's
 * own event type names and a tool count, so it can travel in the error message; tool names, which
 * can name a user's MCP servers, stay in the local log.
 */
export class TurnActivity {
  private lastType: string | null = null;
  private readonly running = new Map<string, string>();

  observe(event: PiRawEvent): void {
    this.lastType = event.type;
    const id = typeof event['toolCallId'] === 'string' ? event['toolCallId'] : null;
    if (id === null) return;
    if (event.type === 'tool_execution_start') this.running.set(id, String(event['toolName'] ?? 'unknown'));
    else if (event.type === 'tool_execution_end') this.running.delete(id);
  }

  reset(): void {
    this.lastType = null;
    this.running.clear();
  }

  runningTools(): string[] {
    return [...this.running.values()];
  }

  describe(): string {
    const last = this.lastType === null ? 'no events' : `last event ${this.lastType}`;
    const count = this.running.size;
    const tools = count === 0 ? 'no tool running' : `${count} tool${count === 1 ? '' : 's'} running`;
    return `${last}, ${tools}`;
  }
}
