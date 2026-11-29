// Team-mode vocabulary shared by the transcript, the live event stream and the chat surfaces: what
// a lead's worker tool call did, and which worker a progress row belongs to.

/** One lead action on a worker, carried by the tool row of `worker_spawn` / `worker_send` /
 *  `worker_stop` (any tool-name prefix). `worker_list` carries none. `answer` rows were recorded by
 *  the retired `worker_answer` and survive only in older transcripts. */
export interface TeamActionRef {
  op: 'spawn' | 'send' | 'answer' | 'stop';
  /** Worker name; null when it cannot be resolved. */
  worker: string | null;
  /** spawn: the prompt; send: the message; answer: the answer text or plan feedback. Capped. */
  text?: string;
  /** spawn only: requested backend/model as given (absent = inherited). */
  model?: string;
  /** answer only: plan approvals carry true/false; question answers omit it. */
  approved?: boolean;
}

/** The worker a `worker-progress` row came from. */
export interface TeamWorkerRef {
  name: string;
  sessionId: string;
}

/** Lead text carried on a team action is cut here; the worker's own transcript keeps all of it. */
export const TEAM_ACTION_TEXT_MAX = 4000;

type LiveTeamOp = Exclude<TeamActionRef['op'], 'answer'>;

const TEAM_ACTION_OPS: Readonly<Record<string, LiveTeamOp>> = {
  worker_spawn: 'spawn', worker_send: 'send', worker_stop: 'stop',
};

/** The worker tool a call names, whatever server prefix the backend put on it. */
export function teamActionOp(toolName: string): LiveTeamOp | null {
  const raw = toolName.split('__').at(-1)?.split('.').at(-1) ?? toolName;
  return TEAM_ACTION_OPS[raw] ?? null;
}

function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function capped(text: string): string | undefined {
  if (!text) return undefined;
  return text.length > TEAM_ACTION_TEXT_MAX ? `${text.slice(0, TEAM_ACTION_TEXT_MAX)}…` : text;
}

/**
 * What a lead's worker tool call does, read off its input. Null for any other tool, including
 * `worker_list`, which changes nothing.
 */
export function teamActionFromToolCall(toolName: string, input: unknown): TeamActionRef | null {
  const op = teamActionOp(toolName);
  if (!op || !input || typeof input !== 'object' || Array.isArray(input)) return null;
  const record = input as Record<string, unknown>;
  switch (op) {
    case 'spawn': {
      const text = capped(str(record.prompt));
      const model = str(record.model) || str(record.backend);
      return { op, worker: str(record.name) || null, ...(text ? { text } : {}), ...(model ? { model } : {}) };
    }
    case 'send': {
      const text = capped(str(record.message));
      return { op, worker: str(record.worker) || null, ...(text ? { text } : {}) };
    }
    case 'stop':
      return { op, worker: str(record.worker) || null };
  }
}
