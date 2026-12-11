// Pure view-model for DM-message notifications (design 18a). Framework-agnostic and
// deterministic so it can be unit-tested without a DOM — the React glue
// (`useDmNotifications` + `NotificationToaster`) delegates all shaping here.
//
// A "DM message" is an assistant message Cortex posts in a user's direct chat session
// (origin='direct'); the workbench streams these as `session.message` events. This module
// turns one such event into the toast's on-screen shape.

import { en, type Vocab } from '@/i18n/vocab';

export type NotificationLevel = 'info' | 'warning' | 'error';

/** Generic titles for a notification whose source has no name of its own. */
export type NotificationVocab = Pick<Vocab, 'notifNewMessage' | 'notifSystemNotice'>;

/** One notification bubble (scheme 18a). */
export interface NotificationItem {
  id: string;
  level: NotificationLevel;
  /** Bold ink title — the conversation the message came from (session label/name). */
  title: string;
  /** One-line mono metadata preview of the message body. */
  meta: string;
  /** ISO-8601 timestamp the message was posted. */
  ts: string;
  /** The direct session this message belongs to (for click-through navigation). */
  sessionId: string;
  /** The project the session belongs to; null when unknown (honest, not fabricated). */
  projectId: string | null;
  /** An agenda reminder's item and occurrence: a click opens that item instead of a session. */
  agenda?: { itemId: string; occurrence: string };
}

/** Max characters shown in the mono preview line before ellipsis (single-line bubble). */
const PREVIEW_MAX = 96;

/** Collapse whitespace and clip to `PREVIEW_MAX` chars with a trailing ellipsis. */
function previewText(text: string): string {
  const collapsed = (text ?? '').replace(/\s+/g, ' ').trim();
  if (collapsed.length <= PREVIEW_MAX) return collapsed;
  return collapsed.slice(0, PREVIEW_MAX - 1).trimEnd() + '…';
}

export interface BuildNotificationInput {
  id: string;
  sessionId: string;
  /** Session label or short ID for the title; null/empty falls back to a generic title. */
  sessionLabel: string | null;
  projectId: string | null;
  /** The assistant message body. */
  text: string;
  ts: string;
  /** Vocab for the fallback title, in the UI language; defaults to English. */
  L?: NotificationVocab;
}

/** Shape a session-message event into a NotificationItem. Title = session label or short ID, meta =
 *  a one-line preview of the message body. Level is always 'info' — the honest level for a
 *  chat reply (no severity guessing / fabrication). */
export function buildNotification(input: BuildNotificationInput): NotificationItem {
  const label = (input.sessionLabel ?? '').trim();
  return {
    id: input.id,
    level: 'info',
    title: label || (input.L ?? en).notifNewMessage,
    meta: previewText(input.text),
    ts: input.ts,
    sessionId: input.sessionId,
    projectId: input.projectId,
  };
}

export interface BuildSystemNoticeInput {
  id: string;
  /** The notice body (from the `system.notice` event `text`). */
  text: string;
  /** Severity — server-classified. */
  level: NotificationLevel;
  /** Optional short title (e.g. "Disk"); falls back to a generic label when blank. */
  title?: string;
  ts?: string;
  /** Vocab for the fallback title, in the UI language; defaults to English. */
  L?: NotificationVocab;
}

/** Shape a `system.notice` event (server broadcasts: restart, hot-reload, disk, rate-limit) into a
 *  NotificationItem. Unlike a DM reply these carry a server-classified level and are not tied to a
 *  conversation, so `sessionId` is empty (no click-through target) and `projectId` is null. */
export function buildSystemNotice(input: BuildSystemNoticeInput): NotificationItem {
  const title = (input.title ?? '').trim();
  return {
    id: input.id,
    level: input.level,
    title: title || (input.L ?? en).notifSystemNotice,
    meta: previewText(input.text),
    ts: input.ts ?? new Date().toISOString(),
    sessionId: '',
    projectId: null,
  };
}

/** Whether a level auto-dismisses (info) or stays resident until dismissed (warning/error).
 *  Scheme 18a 两级停留: info 6s auto; warning/error 常驻. */
export function isTransient(level: NotificationLevel): boolean {
  return level === 'info';
}
