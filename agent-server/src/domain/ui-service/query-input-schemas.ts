import { z } from 'zod';

export const sessionsListInput = z.object({
  projectId: z.string().optional(),
  resumable: z.boolean().optional(),
  /** Restrict to a single initiation origin. The workbench left rail passes 'direct' so
   *  only user conversations show; thread/scheduled sessions live in their own views. */
  origin: z.enum(['direct', 'thread', 'scheduled']).optional(),
  /** Only the sessions that belong to this board. */
  boardId: z.string().max(128).optional(),
});

/** The rail's share of the session list: see `query/session-window.ts`. */
export const sessionsWindowInput = z.object({
  /** Rows per project folder (default 8). */
  perProject: z.number().int().min(1).max(200).optional(),
  /** Projects to send whole: the ones the reader expanded. */
  fullProjects: z.array(z.string().max(128)).max(200).optional(),
  /** Sessions to send whatever their age: the ones open on this client. */
  include: z.array(z.string().max(128)).max(50).optional(),
  /** Rows to send for these projects instead of `perProject`: the ones the reader scrolled further into. */
  depth: z.record(z.string().max(128), z.number().int().min(1).max(10_000)).optional(),
  /** Only this project's direct sessions (and no scheduled runs): one project's next page. */
  projectId: z.string().max(128).optional(),
});

export const sessionsGetInput = z.object({
  sessionId: z.string().min(1).max(128),
});

export const sessionsSearchInput = z.object({
  query: z.string().trim().min(1).max(200),
  origin: z.enum(['direct', 'thread', 'scheduled']).optional(),
  limit: z.number().int().min(1).max(200).optional(),
});

export const sessionsTranscriptInput = z.object({
  sessionId: z.string(),
  compactSubagents: z.boolean().optional(),
  /** Cursor from a previous response. Asks for the rows that changed since it, not the transcript. */
  since: z.string().max(64).optional(),
  /** Compact only. Send just the last whole turns, at least this many rows of them. */
  tailRows: z.number().int().positive().optional(),
  /** Compact only. Send the whole turns before this absolute row instead of the tail. */
  beforeRow: z.number().int().nonnegative().optional(),
  /** With `beforeRow`: at least this many rows of them (default: one turn). */
  pageRows: z.number().int().positive().optional(),
});

export const sessionsSubagentTranscriptInput = z.object({
  sessionId: z.string(),
  subagentId: z.string().min(1).max(512),
});

export const sessionsDebugDetailsInput = z.object({
  sessionId: z.string(),
  ref: z.string().min(1).max(512),
});

export const sessionsPendingInteractionInput = z.object({
  sessionId: z.string().min(1),
});

export const sessionsCacheHeatInput = z.object({
  sessionId: z.string().min(1),
});

export const schedulesListInput = z.object({
  projectId: z.string().optional(),
  paused: z.boolean().optional(),
});

export const boardsListInput = z.object({
  projectId: z.string().optional(),
});

export const boardsGetInput = z.object({
  boardId: z.string(),
});

export const boardsDecisionsInput = z.object({
  boardId: z.string(),
});

export const boardsStyleInput = z.object({});

/** Waitpoints belonging to ONE session. Scoped server-side: the client cannot compute the match
 *  because SessionInfo carries no `channel` (see WaitpointInfo for the ownership rule). */
export const waitpointsListInput = z.object({
  sessionId: z.string().min(1),
});

/** Monitors belonging to ONE session, by the same server-side ownership rule as waitpoints. */
export const monitorsListInput = z.object({
  sessionId: z.string().min(1),
});

export const executionsListInput = z.object({
  status: z.array(z.string()).optional(),
  limit: z.number().optional(),
});

export const executionsGetInput = z.object({
  executionId: z.string(),
});

export const memoryTreeInput = z.object({
  projectId: z.string(),
});

export const memoryFileInput = z.object({
  projectId: z.string(),
  /** Path relative to the project root. Absolute paths / `..` traversal / symlink escape are rejected. */
  path: z.string(),
});

export const approvalsListInput = z.object({
  /** Filter to a single approval status. Omitted → all entries. */
  status: z.enum(['pending', 'approved', 'rejected', 'failed']).optional(),
});

export const issuesListInput = z.object({
  /** Issues are per-project (`<contextDir>/ISSUES.md`) — the project is required. */
  projectId: z.string(),
});

export const notesListInput = z.object({
  projectId: z.string(),
});
