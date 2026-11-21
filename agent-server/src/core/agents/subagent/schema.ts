import type { Backend } from '@core/types/agent-types.js';
import type { Invocation, SubagentMode, SubagentTask } from './types.js';

export const MAX_SUBAGENT_TASKS = 8;
/** One daemon-wide ceiling for both backends. A `claude` child is a CLI subprocess and a `pi`
 *  child a nested in-process session, but the cap is deliberately the same number. */
export const MAX_SUBAGENT_CONCURRENCY = 8;

export const SUBAGENT_MODEL_DESCRIPTION =
  'Model override: pi provider/model[:thinking], claude model ID. Default: role model, then parent model.';

export const SUBAGENT_BACKEND_DESCRIPTION =
  'Backend override. Default: role backend, then parent backend.';

export const SUBAGENT_DESCRIPTION =
  'Delegate isolated, one-shot work; children cannot delegate. Give self-contained prompts. '
  + 'Use one mode: the single fields, parallel, or chain; both backends. '
  + 'clean (for work Cortex context must not shape): the child starts in a fresh workspace with '
  + 'its brief and the files listed, copied to inputs/. The brief must stand alone and name them '
  + 'as inputs/<name>. To let the child use paths outside its workspace, list them in allow — only '
  + 'paths the user authorized; children of a clean session also get its authorized paths. '
  + 'The result ends with the workspace path holding its output.';

export const SUBAGENT_PARALLEL_DESCRIPTION = 'Tasks to run concurrently, each with the single-mode fields.';
export const SUBAGENT_CHAIN_DESCRIPTION =
  'Tasks to run in order, each with the single-mode fields; {previous} inserts the prior output.';

export const SUBAGENT_CLEAN_DESCRIPTION =
  'Run in a fresh workspace without Cortex context. Implied by files.';

export const SUBAGENT_FILES_DESCRIPTION =
  'Files or directories (absolute or ~ paths) copied into the workspace inputs/. Implies clean.';

export const SUBAGENT_ALLOW_DESCRIPTION =
  'Paths the user authorized that the child may use in place: path (absolute or ~), device for a '
  + 'path on a connected device, write (default true; false for read only).';

const TASK_KEYS = ['description', 'prompt', 'subagent_type'] as const;

export function parseBackendField(value: unknown, where: string): Backend | undefined {
  if (value === undefined || value === null) return undefined;
  if (value === 'claude' || value === 'pi') return value;
  throw new Error(`${where} backend must be "claude" or "pi".`);
}

function validateTask(task: SubagentTask): void {
  for (const key of TASK_KEYS) {
    if (typeof task[key] !== 'string' || task[key].trim() === '') {
      throw new Error(`Agent task requires a non-empty ${key}.`);
    }
  }
  parseBackendField((task as unknown as Record<string, unknown>).backend, 'Agent task');
  validateCleanFields(task);
}

function validateCleanFields(task: SubagentTask): void {
  if (task.clean !== undefined && typeof task.clean !== 'boolean') {
    throw new Error('Agent task clean must be a boolean.');
  }
  const files = task.files as unknown;
  if (files !== undefined && (!Array.isArray(files) || files.some((file) => typeof file !== 'string' || file.trim() === ''))) {
    throw new Error('Agent task files must be a list of non-empty paths.');
  }
  const allow = task.allow as unknown;
  if (allow !== undefined && (!Array.isArray(allow) || !allow.every(isAllowEntry))) {
    throw new Error('Agent task allow must be a list of { path, device?, write? } with a non-empty path.');
  }
}

function isAllowEntry(value: unknown): boolean {
  const entry = value as Record<string, unknown> | null;
  if (!entry || typeof entry !== 'object' || typeof entry.path !== 'string' || entry.path.trim() === '') return false;
  const deviceOk = entry.device === undefined || (typeof entry.device === 'string' && entry.device.trim() !== '');
  return deviceOk && (entry.write === undefined || typeof entry.write === 'boolean');
}

function checkedInvocation(mode: SubagentMode, tasks: SubagentTask[]): Invocation {
  if (tasks.length === 0) throw new Error(`${mode} requires at least one task.`);
  if (tasks.length > MAX_SUBAGENT_TASKS) {
    throw new Error(`Agent ${mode} task maximum is ${MAX_SUBAGENT_TASKS}.`);
  }
  for (const task of tasks) validateTask(task);
  return { mode, tasks };
}

/** Exactly one of: the single-mode fields, `parallel`, or `chain`. */
export function resolveInvocation(params: unknown): Invocation {
  const record = (params ?? {}) as Record<string, unknown>;
  const hasSingle = TASK_KEYS.some((key) => key in record);
  const hasParallel = Array.isArray(record.parallel);
  const hasChain = Array.isArray(record.chain);
  if (Number(hasSingle) + Number(hasParallel) + Number(hasChain) !== 1) {
    throw new Error('Provide exactly one Agent mode: single fields, parallel, or chain.');
  }
  if (hasParallel) return checkedInvocation('parallel', record.parallel as SubagentTask[]);
  if (hasChain) return checkedInvocation('chain', record.chain as SubagentTask[]);
  const task = record as unknown as SubagentTask;
  validateTask(task);
  return { mode: 'single', tasks: [task] };
}
