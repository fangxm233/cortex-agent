import * as fs from 'node:fs/promises';
import * as path from 'path';
import { JsonRepository } from '@core/json-repository.js';
import { STORE_DIR } from '@core/paths.js';
import type { AgendaFile, AgendaItem, AgendaKind, AgendaReminderFired, AgendaSettings } from '@core/types/agenda.js';

export const AGENDA_FILE = path.join(STORE_DIR, 'agenda.json');
export const RECENT_FIRED_CAP = 100;

export function defaultAgendaSettings(timeZone: string): AgendaSettings {
  return { defaultTimezone: timeZone, defaultReminders: { event: [15], task: [1440, 120] }, imReminders: true };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Each kind a file may hold, current or from before events and tasks: a deadline or a memo is a task
 *  (with or without a due date), a milestone an event without an end. */
const KIND_OF: Record<string, AgendaKind> = { event: 'event', task: 'task', deadline: 'task', memo: 'task', milestone: 'event' };
const LEGACY_KINDS = new Set(['deadline', 'memo', 'milestone']);

/** What an undated task cannot have. */
const DATED_ONLY = ['allDay', 'start', 'end', 'timezone', 'startAt', 'endAt', 'reminders', 'repeat', 'exdates', 'overrides', 'wake'];

function list(value: unknown): number[] | undefined {
  return Array.isArray(value) ? value as number[] : undefined;
}

function migrateSettings(raw: unknown, timeZone: string): AgendaSettings {
  const base = defaultAgendaSettings(timeZone);
  if (!isRecord(raw)) return base;
  const reminders = isRecord(raw.defaultReminders) ? raw.defaultReminders : {};
  return {
    defaultTimezone: typeof raw.defaultTimezone === 'string' ? raw.defaultTimezone : base.defaultTimezone,
    defaultReminders: {
      event: list(reminders.event) ?? base.defaultReminders.event,
      // A task takes over the deadline reminders.
      task: list(reminders.task) ?? list(reminders.deadline) ?? base.defaultReminders.task,
    },
    imReminders: typeof raw.imReminders === 'boolean' ? raw.imReminders : base.imReminders,
  };
}

/** An event has no done state, not even on one occurrence. */
function clearEventStatus(item: Record<string, unknown>): void {
  item.status = 'open';
  delete item.completedAt;
  if (!isRecord(item.overrides)) return;
  for (const ov of Object.values(item.overrides)) if (isRecord(ov)) delete ov.status;
}

/** One stored record in the current shape, or null when it is not an item at all. Dated items need a
 *  start and a zone; only a task may have neither. */
function migrateItem(raw: unknown): AgendaItem | null {
  if (!isRecord(raw) || typeof raw.id !== 'string') return null;
  const hasStart = typeof raw.start === 'string';
  if (hasStart && typeof raw.timezone !== 'string') return null;
  const kind = KIND_OF[String(raw.kind)] ?? (hasStart ? 'event' : null);
  if (!kind || (kind === 'event' && !hasStart)) return null;
  const item: Record<string, unknown> = { ...raw, kind };
  if (!isRecord(item.reminderState) || !hasStart) item.reminderState = {};
  if (!hasStart) for (const key of DATED_ONLY) delete item[key];
  if (kind === 'event') clearEventStatus(item);
  else if (item.status !== 'done') item.status = 'open';
  return item as unknown as AgendaItem;
}

function migrateFired(raw: unknown): AgendaReminderFired | null {
  if (!isRecord(raw)) return null;
  const kind = KIND_OF[String(raw.kind)];
  return kind ? { ...raw, kind } as unknown as AgendaReminderFired : null;
}

/** Shape guard: fills defaults, maps old kinds, drops malformed records. Idempotent. */
function makeMigrate(timeZone: () => string) {
  return (raw: unknown): AgendaFile => {
    const data = isRecord(raw) ? raw : {};
    const items = (Array.isArray(data.items) ? data.items : []).map(migrateItem).filter((i) => i !== null);
    const fired = (Array.isArray(data.recentFired) ? data.recentFired : []).map(migrateFired).filter((f) => f !== null);
    return {
      items,
      settings: migrateSettings(data.settings, timeZone()),
      recentFired: fired.slice(-RECENT_FIRED_CAP),
    };
  };
}

function hasLegacyKinds(raw: unknown): boolean {
  return isRecord(raw) && Array.isArray(raw.items) && raw.items.some((i) => isRecord(i) && LEGACY_KINDS.has(String(i.kind)));
}

/** `data/agenda.json`. Only the daemon writes it; the UI and the MCP tools go through the daemon. */
export class AgendaRepo {
  private readonly repo: JsonRepository<AgendaFile>;
  private readonly filePath: string;
  private backup: Promise<void> | null = null;

  constructor(opts: { filePath?: string; timeZone: () => string }) {
    const migrate = makeMigrate(opts.timeZone);
    this.filePath = opts.filePath ?? AGENDA_FILE;
    this.repo = new JsonRepository<AgendaFile>({
      filePath: this.filePath,
      defaultValue: () => migrate({}),
      migrate,
    });
  }

  /** Before the first read maps old kinds (and writes the result back), keep the file as it was
   *  beside it, once. */
  private keepLegacyCopy(): Promise<void> {
    this.backup ??= (async () => {
      try {
        const text = await fs.readFile(this.filePath, 'utf8');
        if (hasLegacyKinds(JSON.parse(text))) await fs.writeFile(`${this.filePath}.v1.bak`, text, { flag: 'wx' });
      } catch {
        // No file, unreadable JSON (the repository recovers it) or a copy already kept.
      }
    })();
    return this.backup;
  }

  async read(): Promise<AgendaFile> {
    await this.keepLegacyCopy();
    return this.repo.read();
  }

  async mutate<R>(fn: (cur: AgendaFile) => { next: AgendaFile; result: R }): Promise<R> {
    await this.keepLegacyCopy();
    return this.repo.mutate(fn);
  }
}
