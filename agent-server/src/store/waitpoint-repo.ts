import * as path from 'path';
import { JsonRepository } from '@core/json-repository.js';
import { STORE_DIR } from '@core/paths.js';

export const WAITPOINTS_FILE = path.join(STORE_DIR, 'waitpoints.json');

/** Terminal signals resolve a waitpoint; `progress` is recorded but never resolves one. */
export type SignalStatus = 'ok' | 'fail' | 'progress';

export type WaitpointState = 'armed' | 'fired' | 'expired' | 'cancelled';

/** Where the signal is expected to come from. Drives whether the sweep drains a device's spool dir. */
export type WaitpointEmitFrom = { kind: 'local' } | { kind: 'device'; device: string };

export interface WaitpointOwner {
  /** Cortex session that created it. Diagnostic — delivery is addressed by `channel`. */
  sessionId: string;
  /** The conduit the wake turn is delivered to. Find-or-creates a session if it is gone. */
  channel: string;
  project?: string | null;
}

export interface WaitpointSignal {
  at: number;
  status: SignalStatus;
  /** Quorum member key this signal counts for. Absent ⇒ an anonymous slot is allocated. */
  member?: string | null;
  message?: string | null;
  data?: unknown;
  /** Free-form provenance for the notice, e.g. `http`, `spool`, `device:cluster`. */
  source: string;
  /** Idempotency key. A second signal carrying a key already present is dropped as a duplicate. */
  dedupeKey?: string | null;
  /** Set once this signal has been folded into a delivered wake notice, so a later wake on the
   *  same (mailbox) waitpoint reports only what is new. */
  deliveredAt?: number | null;
}

export interface Waitpoint {
  /** `wp_<12 hex>`. Public — appears in notices and logs. */
  id: string;
  /** sha256 of the capability secret. The plaintext is returned once, at creation, and never stored. */
  secretHash: string;
  label: string;
  /** What the agent said it was waiting for. Echoed into the wake notice so a cold turn is self-contained. */
  intent: string;
  owner: WaitpointOwner;
  emitFrom: WaitpointEmitFrom;
  /** `need` terminal signals resolve it. A create-time `'all'` is collapsed to the member count,
   *  and `migrate` collapses any stored `'all'` the same way, so readers always see a number. */
  quorum: { need: number; members: string[]; got: string[] };
  /** A `fail` resolves immediately even when the quorum is unmet — "tell me when the first one breaks". */
  failFast: boolean;
  /** How many times it may fire before closing. 1 = one-shot (default); >1 = a mailbox. */
  maxSignals: number;
  fires: number;
  /** Signals landing within this window after the first are folded into one wake notice. */
  coalesceMs: number;
  createdAt: number;
  expiresAt: number;
  /** Set when the waitpoint left `armed`. Echoed on a late signal so the caller can log it. */
  resolvedAt?: number | null;
  state: WaitpointState;
  signals: WaitpointSignal[];
  /** WAL bit: a fire that has not been delivered yet. Replayed at boot and by the sweep.
   *  `heldByCap` marks a pending wake the hourly cap delayed, so its notice says it is late. */
  delivery: {
    pending: boolean; inFlight?: boolean; attempts: number; lastError?: string | null; lastAt?: number | null; heldByCap?: boolean;
    /** Frozen source range until the gateway confirms a durable handoff. Optional for old records. */
    handoff?: { deliveryId: string; text: string; signalEnd: number; fires: number; expired: boolean };
  };
  /** Wake timestamps, newest last. Sliding-window rate limit input. */
  wakes: number[];
  /** A fire the hourly wake cap is holding back. Its signals are recorded; the sweep releases the
   *  wake once the window has room again. */
  wakeHeld?: boolean;
  /** How many quorum slots were filled when it last fired. A mailbox clears `quorum.got` for the
   *  next round at that moment, so the notice for the fire reads its count from here. */
  lastFireGot?: number;
}

/** Shape of waitpoints.json: `{ "wp_…": Waitpoint, … }` */
export type WaitpointsData = Record<string, Waitpoint>;

function defaultData(): WaitpointsData {
  return {};
}

/**
 * Shape guard. Must be idempotent: JsonRepository runs migrate on every cold read and writes the
 * result straight back when it differs, so a non-idempotent migrate rewrites the file on every boot.
 */
function migrate(raw: unknown): WaitpointsData {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return defaultData();
  const out: WaitpointsData = {};
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value !== 'object' || value === null) continue;
    const wp = value as Waitpoint & { rateLimitNotified?: unknown };
    if (typeof wp.id !== 'string' || typeof wp.secretHash !== 'string') continue;
    if (wp.quorum && !(typeof wp.quorum.need === 'number' && Number.isFinite(wp.quorum.need) && wp.quorum.need > 0)) {
      wp.quorum.need = Array.isArray(wp.quorum.members) && wp.quorum.members.length > 0 ? wp.quorum.members.length : 1;
    }
    // Retired latch: it never reset, so a stored `true` would mean nothing now.
    delete wp.rateLimitNotified;
    out[id] = wp;
  }
  return out;
}

export class WaitpointRepo {
  private readonly _repo: JsonRepository<WaitpointsData>;

  constructor(opts: { filePath?: string } = {}) {
    this._repo = new JsonRepository<WaitpointsData>({
      filePath: opts.filePath ?? WAITPOINTS_FILE,
      defaultValue: defaultData,
      migrate,
    });
  }

  async get(id: string): Promise<Waitpoint | null> {
    const data = await this._repo.read();
    return data[id] ?? null;
  }

  async list(): Promise<Waitpoint[]> {
    return Object.values(await this._repo.read());
  }

  async listArmed(): Promise<Waitpoint[]> {
    return (await this.list()).filter((wp) => wp.state === 'armed');
  }

  async insert(wp: Waitpoint): Promise<void> {
    await this._repo.mutate((data) => {
      data[wp.id] = wp;
      return { next: data, result: undefined };
    });
  }

  /**
   * Read-modify-write one waitpoint under the repo mutex. The callback receives the live record and
   * returns `{ next, result }`; returning `next: null` deletes it. Resolves to `null` when the id is
   * unknown, so callers can distinguish "gone" from "handled".
   */
  async update<R>(
    id: string,
    fn: (wp: Waitpoint) => { next: Waitpoint | null; result: R },
  ): Promise<R | null> {
    return this._repo.mutate((data) => {
      const current = data[id];
      if (!current) return { next: data, result: null as R | null };
      const { next, result } = fn(current);
      if (next === null) delete data[id];
      else data[id] = next;
      return { next: data, result: result as R | null };
    });
  }

  /** Generic mutate passthrough for composite operations (sweeps touching many records at once). */
  async mutate<R>(fn: (data: WaitpointsData) => { next: WaitpointsData; result: R }): Promise<R> {
    return this._repo.mutate(fn);
  }

  /** Wait for any in-flight mutate() to complete. For graceful SIGTERM drain. */
  flush(): Promise<void> {
    return this._repo.flush();
  }
}

export const waitpointRepo = new WaitpointRepo();
