import * as path from 'path';
import { JsonRepository } from '@core/json-repository.js';
import { STORE_DIR } from '@core/paths.js';
import type { AgendaFile, AgendaItem, AgendaSettings } from '@core/types/agenda.js';

export const AGENDA_FILE = path.join(STORE_DIR, 'agenda.json');
export const RECENT_FIRED_CAP = 100;

export function defaultAgendaSettings(timeZone: string): AgendaSettings {
  return { defaultTimezone: timeZone, defaultReminders: { event: [15], deadline: [1440, 120], milestone: [0] }, imReminders: true };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function migrateSettings(raw: unknown, timeZone: string): AgendaSettings {
  const base = defaultAgendaSettings(timeZone);
  if (!isRecord(raw)) return base;
  const reminders = isRecord(raw.defaultReminders) ? raw.defaultReminders : {};
  return {
    defaultTimezone: typeof raw.defaultTimezone === 'string' ? raw.defaultTimezone : base.defaultTimezone,
    defaultReminders: {
      event: Array.isArray(reminders.event) ? reminders.event as number[] : base.defaultReminders.event,
      deadline: Array.isArray(reminders.deadline) ? reminders.deadline as number[] : base.defaultReminders.deadline,
      milestone: Array.isArray(reminders.milestone) ? reminders.milestone as number[] : base.defaultReminders.milestone,
    },
    imReminders: typeof raw.imReminders === 'boolean' ? raw.imReminders : base.imReminders,
  };
}

/** A memo needs only an id; a timed item also its start and zone. */
function isItem(value: unknown): value is AgendaItem {
  if (!isRecord(value) || typeof value.id !== 'string') return false;
  return value.kind === 'memo' || (typeof value.start === 'string' && typeof value.timezone === 'string');
}

/** Shape guard: fills defaults, drops malformed records. Idempotent. */
function makeMigrate(timeZone: () => string) {
  return (raw: unknown): AgendaFile => {
    const data = isRecord(raw) ? raw : {};
    const items = (Array.isArray(data.items) ? data.items : []).filter(isItem);
    for (const item of items) item.reminderState ??= {};
    return {
      items,
      settings: migrateSettings(data.settings, timeZone()),
      recentFired: (Array.isArray(data.recentFired) ? data.recentFired : []).slice(-RECENT_FIRED_CAP),
    };
  };
}

/** `data/agenda.json`. Only the daemon writes it; the UI and the MCP tools go through the daemon. */
export class AgendaRepo {
  private readonly repo: JsonRepository<AgendaFile>;

  constructor(opts: { filePath?: string; timeZone: () => string }) {
    const migrate = makeMigrate(opts.timeZone);
    this.repo = new JsonRepository<AgendaFile>({
      filePath: opts.filePath ?? AGENDA_FILE,
      defaultValue: () => migrate({}),
      migrate,
    });
  }

  read(): Promise<AgendaFile> {
    return this.repo.read();
  }

  mutate<R>(fn: (cur: AgendaFile) => { next: AgendaFile; result: R }): Promise<R> {
    return this.repo.mutate(fn);
  }
}
