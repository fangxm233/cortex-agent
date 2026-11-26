import * as path from 'path';
import { JsonRepository } from '@core/json-repository.js';
import { STORE_DIR } from '@core/paths.js';

export const MONITORS_FILE = path.join(STORE_DIR, 'monitors.json');

/** Why a monitor ended. Every reason but a `monitor_stop` sends one final wake. */
export type MonitorEndReason = 'exit' | 'expired' | 'cap' | 'unreachable' | 'lost';

export interface MonitorEnd {
  reason: MonitorEndReason;
  /** Why, as the clause the final wake prints after "ended:". */
  detail: string;
  /** Last stderr lines of a command that exited non-zero. */
  stderr?: string;
}

export interface MonitorOwner {
  sessionId: string;
  channel: string;
  project: string | null;
}

/**
 * One running watch. The command runs detached from the server, so the record is what lets a
 * restarted server pick the watch up again: `offset` is how far into the command's stdout it has
 * read, `pending` the lines read but not yet delivered. A record is removed once it has ended and
 * its final wake has been delivered.
 */
export interface MonitorRecord {
  id: string;
  label: string;
  command: string;
  owner: MonitorOwner;
  /** Connected device the command runs on; null = this machine. */
  device: string | null;
  cwd: string | null;
  createdAt: number;
  expiresAt: number;
  maxWakes: number;
  offset: number;
  pending: string[];
  /** Lines dropped from the middle of `pending` to keep it bounded. */
  omitted: number;
  pendingSince: number | null;
  wakes: number;
  lastWakeAt: number | null;
  lastReadAt: number | null;
  /** First failed read of an unbroken run of failures; null while reads succeed. */
  readFailingSince: number | null;
  /** Set once the monitor has ended; its final wake is still owed while the record exists. */
  end: MonitorEnd | null;
  /** Frozen batch retried before reading more stdout; absent in legacy records. */
  handoff?: { deliveryId: string; text: string };
}

export type MonitorsData = Record<string, MonitorRecord>;

function defaultData(): MonitorsData {
  return {};
}

/** Shape guard. Idempotent: JsonRepository writes the result back when it differs. */
function migrate(raw: unknown): MonitorsData {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return defaultData();
  const out: MonitorsData = {};
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    const record = value as MonitorRecord | null;
    if (!record || typeof record.id !== 'string' || typeof record.command !== 'string') continue;
    out[id] = record;
  }
  return out;
}

export class MonitorRepo {
  private readonly repo: JsonRepository<MonitorsData>;

  constructor(opts: { filePath?: string } = {}) {
    this.repo = new JsonRepository<MonitorsData>({
      filePath: opts.filePath ?? MONITORS_FILE,
      defaultValue: defaultData,
      migrate,
    });
  }

  async get(id: string): Promise<MonitorRecord | null> {
    return (await this.repo.read())[id] ?? null;
  }

  async list(): Promise<MonitorRecord[]> {
    return Object.values(await this.repo.read());
  }

  async put(record: MonitorRecord): Promise<void> {
    await this.repo.mutate((data) => {
      data[record.id] = record;
      return { next: data, result: undefined };
    });
  }

  /** Replace a record only if it still exists: a concurrent stop must not be undone by a tick. */
  async replace(record: MonitorRecord): Promise<boolean> {
    return this.repo.mutate((data) => {
      if (!data[record.id]) return { next: data, result: false };
      data[record.id] = record;
      return { next: data, result: true };
    });
  }

  async remove(id: string): Promise<boolean> {
    return this.repo.mutate((data) => {
      const existed = Boolean(data[id]);
      delete data[id];
      return { next: data, result: existed };
    });
  }
}

export const monitorRepo = new MonitorRepo();
