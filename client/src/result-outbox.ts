import type { ResultFrame } from './protocol.js';

/** The part of a WebSocket the outbox uses. */
export interface OutboxSocket {
  readonly readyState: number;
  send(data: string, cb?: (err?: Error) => void): void;
}

const OPEN = 1;

/**
 * Results sent on a socket that closes within this window go out again after the reconnect. When
 * the link drops on the server's side, this end can keep a socket that looks open for a while, and
 * whatever it sends then is lost. The window outlasts the server's 60 s reconnect window, so a
 * result the server may still be waiting for is never written off. The server ignores a result it
 * already has.
 */
export const RESEND_WINDOW_MS = 90_000;

/** Undelivered results older than this are dropped: the server has failed those commands by then. */
export const UNDELIVERED_TTL_MS = 5 * 60_000;

const MAX_UNDELIVERED = 64;

interface Entry {
  frame: ResultFrame;
  /** When the command finished. */
  at: number;
}

interface SentEntry extends Entry {
  sentAt: number;
}

/**
 * Command results that outlive the connection their command arrived on. A command keeps running
 * through a disconnect; its result goes out on whatever socket is open when it finishes, or waits
 * here for the next one. The next hello lists `pendingIds()` so the server keeps exactly those
 * commands pending across the reconnect.
 */
export class ResultOutbox {
  private readonly running = new Set<string>();
  private readonly undelivered = new Map<string, Entry>();
  private readonly sent = new Map<OutboxSocket, SentEntry[]>();

  constructor(private readonly now: () => number = Date.now) {}

  begin(commandId: string): void {
    this.running.add(commandId);
  }

  /** Deliver a finished command's result on `socket`, or keep it for the next connection. */
  deliver(frame: ResultFrame, socket: OutboxSocket | null): void {
    this.running.delete(frame.commandId);
    this.send({ frame, at: this.now() }, socket);
  }

  /** Commands the server should keep pending: still running, or finished but not delivered. */
  pendingIds(): string[] {
    this.expire();
    return [...this.running, ...this.undelivered.keys()];
  }

  /** Send everything kept, on a socket that has just said hello. */
  flush(socket: OutboxSocket): void {
    this.expire();
    const entries = [...this.undelivered.values()];
    this.undelivered.clear();
    for (const entry of entries) this.send(entry, socket);
  }

  /** `socket` closed: what it sent moments ago may never have arrived. */
  socketClosed(socket: OutboxSocket): void {
    const cutoff = this.now() - RESEND_WINDOW_MS;
    for (const entry of this.sent.get(socket) ?? []) {
      if (entry.sentAt >= cutoff) this.keep({ frame: entry.frame, at: entry.at });
    }
    this.sent.delete(socket);
  }

  private send(entry: Entry, socket: OutboxSocket | null): void {
    if (!socket || socket.readyState !== OPEN) {
      this.keep(entry);
      return;
    }
    try {
      socket.send(JSON.stringify(entry.frame), (err) => { if (err) this.keep(entry); });
    } catch {
      this.keep(entry);
      return;
    }
    this.recordSent(socket, entry);
  }

  private recordSent(socket: OutboxSocket, entry: Entry): void {
    const now = this.now();
    const recent = (this.sent.get(socket) ?? []).filter((e) => e.sentAt >= now - RESEND_WINDOW_MS);
    recent.push({ ...entry, sentAt: now });
    this.sent.set(socket, recent);
  }

  private keep(entry: Entry): void {
    this.undelivered.delete(entry.frame.commandId);
    this.undelivered.set(entry.frame.commandId, entry);
    while (this.undelivered.size > MAX_UNDELIVERED) {
      this.undelivered.delete(this.undelivered.keys().next().value as string);
    }
  }

  private expire(): void {
    const cutoff = this.now() - UNDELIVERED_TTL_MS;
    for (const [id, entry] of this.undelivered) {
      if (entry.at < cutoff) this.undelivered.delete(id);
    }
  }
}
