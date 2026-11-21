import * as path from 'node:path';
import { JsonRepository } from '@core/json-repository.js';
import { STORE_DIR } from '@core/paths.js';

export const RECENT_PATHS_FILE = path.join(STORE_DIR, 'ui', 'recent-paths.json');

/** How many picked paths the list keeps. */
export const RECENT_PATHS_LIMIT = 50;

/** A path the user picked in the path picker; shared by every app connected to this server. */
export interface RecentPathRecord {
  /** Connected device holding the path; absent for the server host. */
  device?: string;
  path: string;
  kind: 'dir' | 'file';
  /** ISO time it was last picked. */
  usedAt: string;
}

function sameTarget(a: RecentPathRecord, b: Pick<RecentPathRecord, 'device' | 'path'>): boolean {
  return (a.device ?? null) === (b.device ?? null) && a.path === b.path;
}

function isRecord(value: unknown): value is RecentPathRecord {
  const row = value as Record<string, unknown> | null;
  return !!row && typeof row.path === 'string' && (row.kind === 'dir' || row.kind === 'file')
    && typeof row.usedAt === 'string' && (row.device === undefined || typeof row.device === 'string');
}

/** A hand-edited or damaged file keeps whatever entries still read as entries. */
function migrate(raw: unknown): RecentPathRecord[] {
  return Array.isArray(raw) ? raw.filter(isRecord) : [];
}

/** Put `entry` first, drop its older copy, keep the newest {@link RECENT_PATHS_LIMIT}. */
export function touchRecentList(list: RecentPathRecord[], entry: RecentPathRecord): RecentPathRecord[] {
  return [entry, ...list.filter((item) => !sameTarget(item, entry))].slice(0, RECENT_PATHS_LIMIT);
}

export class RecentPathsRepo {
  private readonly repo: JsonRepository<RecentPathRecord[]>;

  constructor(filePath: string = RECENT_PATHS_FILE) {
    this.repo = new JsonRepository({ filePath, defaultValue: () => [], migrate });
  }

  /** Most recent first. */
  async list(): Promise<RecentPathRecord[]> {
    return [...await this.repo.read()];
  }

  /** Record a pick and return the updated list. */
  async touch(entry: Omit<RecentPathRecord, 'usedAt'>, now: Date = new Date()): Promise<RecentPathRecord[]> {
    const record: RecentPathRecord = {
      ...(entry.device ? { device: entry.device } : {}), path: entry.path, kind: entry.kind, usedAt: now.toISOString(),
    };
    return this.repo.mutate((cur) => {
      const next = touchRecentList(cur, record);
      return { next, result: [...next] };
    });
  }
}

export const recentPathsRepo = new RecentPathsRepo();
