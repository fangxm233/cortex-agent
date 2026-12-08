import type { SessionInfo } from '@cortex-agent/ui-contract';
import { sessionIdFromHref, sessionLinkHref } from '@/lib/session-link';
import { sessionDisplayTitle } from '@/features/session/metadata/session-display-title';
import { shortSessionId } from '@/features/session/metadata/short-session-id';
import { findPathTrigger } from './path-picker';

// Conversations referenced from a message. They travel in the message text as a trailing block of
// link lines, one `[title](cortex://session/<id>)` per line after a blank line, so every path that
// carries message text carries them too. The composer shows them as chips; `#` under the caret
// opens the picker.

export interface SessionRef {
  sessionId: string;
  title: string;
}

export const MAX_SESSION_REFS = 5;
export const MAX_REF_ROWS = 8;
const TITLE_MAX = 80;

/** The `#query` under the caret: `start` is the `#`, `end` the end of the word it sits in. */
export interface SessionRefTrigger {
  start: number;
  end: number;
  query: string;
}

export interface SessionRefSuggestion {
  key: string;
  ref: SessionRef;
  /** A muted second column: the project of a hit from another one. */
  detail: string | null;
}

// `#` at the start or after whitespace, then a run with no whitespace and no further `#`, so a
// Markdown heading (`# `, `##`) never opens the picker.
const TRIGGER = /(?:^|\s)#([^\s#]*)$/;
const LINE = /^\[([^[\]\n]+)\]\(([^()\s]+)\)$/;

/** A title fit for link text: no brackets or line breaks, one line, capped. */
export function sanitizeRefTitle(title: string, sessionId: string): string {
  const flat = title.replace(/[[\]]/g, '').replace(/\s+/g, ' ').replace(/\\+\s*$/, '').trim();
  const capped = [...flat].length > TITLE_MAX ? `${[...flat].slice(0, TITLE_MAX - 1).join('').trimEnd()}…` : flat;
  return capped || shortSessionId(sessionId);
}

export function formatSessionRef(ref: SessionRef): string {
  return `[${sanitizeRefTitle(ref.title, ref.sessionId)}](${sessionLinkHref(ref.sessionId)})`;
}

/** A line that is exactly one session link (surrounding spaces aside). */
export function parseSessionRefLine(line: string): SessionRef | null {
  const match = LINE.exec(line.trim());
  const sessionId = match ? sessionIdFromHref(match[2]) : null;
  return match && sessionId ? { sessionId, title: match[1] } : null;
}

/** `body`, then a blank line and one link line per reference. */
export function withSessionRefs(refs: readonly SessionRef[], body: string): string {
  if (refs.length === 0) return body;
  const block = refs.map(formatSessionRef).join('\n');
  return body ? `${body}\n\n${block}` : block;
}

function lastContentLine(lines: string[]): number {
  let end = lines.length;
  while (end > 0 && !lines[end - 1].trim()) end--;
  return end;
}

/** The reference block a message ends with, split off its body. Inverse of `withSessionRefs`. */
export function splitSessionRefs(text: string): { body: string; refs: SessionRef[] } {
  const lines = text.split('\n');
  const end = lastContentLine(lines);
  let start = end;
  while (start > 0 && parseSessionRefLine(lines[start - 1])) start--;
  if (start === end) return { body: text, refs: [] };
  const refs = lines.slice(start, end).map((line) => parseSessionRefLine(line)!);
  return { body: lines.slice(0, start).join('\n').trimEnd(), refs: mergeSessionRefs(refs, [], Infinity) };
}

/** `first` then `second`, each conversation once, at most `max`. */
export function mergeSessionRefs(
  first: readonly SessionRef[], second: readonly SessionRef[], max = MAX_SESSION_REFS,
): SessionRef[] {
  const seen = new Set<string>();
  const merged: SessionRef[] = [];
  for (const ref of [...first, ...second]) {
    if (seen.has(ref.sessionId)) continue;
    seen.add(ref.sessionId);
    merged.push(ref);
  }
  return merged.slice(0, max);
}

export function findSessionRefTrigger(text: string, caret: number): SessionRefTrigger | null {
  const match = TRIGGER.exec(text.slice(0, caret));
  if (!match || findPathTrigger(text, caret)) return null;
  const tail = /^[^\s#]*/.exec(text.slice(caret))?.[0] ?? '';
  return { start: caret - match[1].length - 1, end: caret + tail.length, query: match[1] };
}

/** Take the `#query` out of the text; the reference itself becomes a chip. */
export function removeSessionRefTrigger(text: string, trigger: SessionRefTrigger): { text: string; caret: number } {
  const before = text.slice(0, trigger.start);
  let after = text.slice(trigger.end);
  if ((before === '' || /\s$/.test(before)) && /^[ \t]/.test(after)) after = after.slice(1);
  return { text: before + after, caret: trigger.start };
}

function suggestion(session: SessionInfo, currentProjectId: string | null): SessionRefSuggestion {
  return {
    key: session.sessionId,
    ref: { sessionId: session.sessionId, title: sessionDisplayTitle(session, null) },
    detail: session.projectId !== currentProjectId ? session.projectId : null,
  };
}

function lastUsed(session: SessionInfo): number {
  return Date.parse(session.lastUsedAt || session.createdAt) || 0;
}

/** An empty `#`: the project's most recently used conversations. */
export function recentRefRows(
  sessions: readonly SessionInfo[], exclude: ReadonlySet<string>, projectId: string | null,
): SessionRefSuggestion[] {
  return sessions
    .filter((session) => session.projectId === projectId && !exclude.has(session.sessionId))
    .sort((a, b) => lastUsed(b) - lastUsed(a))
    .slice(0, MAX_REF_ROWS)
    .map((session) => suggestion(session, projectId));
}

/** `#query`: the server's title / id matches, from any project, in its order. */
export function searchRefRows(
  hits: readonly SessionInfo[], exclude: ReadonlySet<string>, projectId: string | null,
): SessionRefSuggestion[] {
  return hits
    .filter((session) => !exclude.has(session.sessionId))
    .slice(0, MAX_REF_ROWS)
    .map((session) => suggestion(session, projectId));
}
