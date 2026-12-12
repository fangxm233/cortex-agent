// Agenda: events and tasks with reminders. Shared by the store, the domain, the event bus and the UI
// contract, so the shapes live in core.

/** An event happens at a time: it may have an end, or be just a point in time. A task is something
 *  to get done: its due date (`start`) is optional, it can be done, and an open one past due is
 *  overdue. */
export type AgendaKind = 'event' | 'task';
export type AgendaStatus = 'open' | 'done';
export type AgendaFreq = 'daily' | 'weekly' | 'monthly' | 'yearly';
/** Which occurrences of a repeating item an update or removal touches. */
export type AgendaScope = 'this' | 'following' | 'all';

export interface AgendaRepeat {
  freq: AgendaFreq;
  /** Every N days/weeks/months/years, >= 1. */
  interval: number;
  /** Weekly only, 0=Sun..6=Sat; absent = the weekday of `start`. */
  weekdays?: number[];
  /** Last date 'YYYY-MM-DD', inclusive. Exclusive with `count`. */
  until?: string;
  count?: number;
}

/** Changes to one occurrence of a repeating item, keyed by its original date. */
export interface AgendaOverride {
  start?: string;
  end?: string;
  title?: string;
  location?: string;
  notes?: string;
  status?: AgendaStatus;
}

export type AgendaCreatedBy = { type: 'user' } | { type: 'agent'; sessionId: string };

/** Reminder offsets already sent for one occurrence, against the anchor they were computed for. */
export interface AgendaReminderState {
  anchorAt: number;
  fired: number[];
}

/** What every stored item has. */
interface AgendaItemBase {
  id: string;
  kind: AgendaKind;
  title: string;
  location?: string;
  projectId?: string;
  notes?: string;
  /** Always 'open' for an event. Non-repeating tasks only; a repeating task's occurrences carry
   *  their own in `overrides`. */
  status: AgendaStatus;
  /** A non-repeating task that is done: when it was marked done. */
  completedAt?: number;
  createdBy: AgendaCreatedBy;
  /** UID of the calendar file entry this item was imported from. */
  icsUid?: string;
  /** Always empty for an undated task. */
  reminderState: Record<string, AgendaReminderState>;
  createdAt: number;
  updatedAt: number;
}

/** An event or a task with a due date: an item on the calendar. */
export interface AgendaDatedItem extends AgendaItemBase {
  allDay: boolean;
  /** Wall clock in `timezone`: 'YYYY-MM-DDTHH:mm', or 'YYYY-MM-DD' when allDay. A task's due. */
  start: string;
  /** Events only; absent for a point in time. */
  end?: string;
  /** IANA zone; AoE is 'Etc/GMT+12'. */
  timezone: string;
  /** Epoch ms of the first occurrence. All-day: 00:00 of the date; endAt: 00:00 after the last day. */
  startAt: number;
  endAt?: number;
  /** Minutes before the anchor; 0 = at the time. */
  reminders: number[];
  repeat?: AgendaRepeat;
  exdates?: string[];
  overrides?: Record<string, AgendaOverride>;
  wake?: { sessionId: string };
}

/** A task with no due date: no time, zone, reminders or repeat. */
export interface AgendaUndatedTask extends AgendaItemBase {
  kind: 'task';
  start?: undefined;
}

/** A stored item. Narrow on whether it is dated before touching time fields. */
export type AgendaItem = AgendaDatedItem | AgendaUndatedTask;

export interface AgendaSettings {
  defaultTimezone: string;
  defaultReminders: Record<AgendaKind, number[]>;
  imReminders: boolean;
}

/** `agenda.updateSettings`: any subset, including one reminder list. */
export interface AgendaSettingsPatch {
  defaultTimezone?: string;
  defaultReminders?: Partial<Record<AgendaKind, number[]>>;
  imReminders?: boolean;
}

/** One reminder as it was sent; also the `agenda.reminder` bus payload. */
export interface AgendaReminderFired {
  /** `${itemId}@${occurrence}:${anchorAt}` */
  id: string;
  itemId: string;
  occurrence: string;
  kind: AgendaKind;
  title: string;
  timezone: string;
  /** Wall clock in the item's zone. */
  start: string;
  anchorAt: number;
  firedAt: number;
  /** Whole minutes left at fire time; 0 once the anchor is reached. */
  minutesBefore: number;
  location?: string;
  projectId?: string;
}

export interface AgendaFile {
  items: AgendaItem[];
  settings: AgendaSettings;
  /** Newest last, at most 100: lets a client that was offline catch up. */
  recentFired: AgendaReminderFired[];
}

/** What a person or an agent supplies to create an item. */
export interface AgendaItemInput {
  kind: AgendaKind;
  title: string;
  /** Absent: true when `start` is a bare date. */
  allDay?: boolean;
  /** Required for an event. A task's due; absent or null (or '' in a patch) for an undated task. */
  start?: string | null;
  /** Events only; null or '' clears it on update. */
  end?: string | null;
  /** Absent: `settings.defaultTimezone`. */
  timezone?: string;
  location?: string | null;
  projectId?: string | null;
  notes?: string | null;
  /** Absent: `settings.defaultReminders[kind]`. */
  reminders?: number[];
  repeat?: AgendaRepeat | null;
}

/** A partial update. `''` (or null) clears end/location/notes/projectId, and a task's start (it
 *  becomes undated); `repeat: null` removes the rule. Scope `all` reads `start`/`end` as the series' own; scope `this` as the occurrence's. */
export type AgendaPatch = Partial<AgendaItemInput> & {
  status?: AgendaStatus;
  wake?: { sessionId: string } | null;
};

/** `agenda.update` on the wire: the UI can only remove a wake, never set one. */
export interface AgendaUpdateInput {
  id: string;
  occurrence?: string;
  scope?: AgendaScope;
  patch: Omit<AgendaPatch, 'wake'> & { wake?: null };
}

/** The series or single item as clients see it (no reminder bookkeeping). An undated task has no
 *  `start` or `timezone`, `allDay: false` and `reminders: []`. */
export interface AgendaItemInfo {
  id: string;
  kind: AgendaKind;
  title: string;
  allDay: boolean;
  /** Absent only for an undated task. */
  start?: string;
  end?: string;
  /** Absent only for an undated task. */
  timezone?: string;
  location?: string;
  projectId?: string;
  notes?: string;
  reminders: number[];
  status: AgendaStatus;
  repeat?: AgendaRepeat;
  exdates?: string[];
  overrides?: Record<string, AgendaOverride>;
  wake?: { sessionId: string; sessionTitle?: string };
  createdBy: AgendaCreatedBy;
  icsUid?: string;
  createdAt: number;
  updatedAt: number;
  /** A done non-repeating task: when it was marked done. */
  completedAt?: number;
  /** Server-rendered rule in the server locale, e.g. "Every Mon, Wed". */
  repeatText?: string;
  /** `agenda.tasks` only, on a repeating task: its first occurrence not yet done (overdue or upcoming). */
  nextDue?: { occurrence: string; startAt: number };
}

export interface AgendaOccurrenceInfo {
  itemId: string;
  /** Original date 'YYYY-MM-DD'; a single item uses its start date. */
  occurrence: string;
  kind: AgendaKind;
  title: string;
  allDay: boolean;
  timezone: string;
  location?: string;
  projectId?: string;
  /** Wall clock in the item's zone, after overrides. */
  start: string;
  end?: string;
  startAt: number;
  endAt?: number;
  status: AgendaStatus;
  repeating: boolean;
  /** Open task already past due (an all-day one once its date has ended). */
  overdue: boolean;
}

export interface AgendaListResult {
  occurrences: AgendaOccurrenceInfo[];
  /** Every item an occurrence above refers to. */
  items: AgendaItemInfo[];
  /** Open past-due tasks regardless of range, newest first, at most 50. */
  overdue: AgendaOccurrenceInfo[];
}

export interface AgendaListQuery {
  from: number;
  to: number;
  projectId?: string;
  includeDone?: boolean;
  kind?: AgendaKind;
  /** Case-insensitive match on title, location and notes. */
  query?: string;
}

/** `agenda.tasks`: every task. Open ones first: dated by due (a repeating one by `nextDue`), soonest
 *  first, then undated ones newest first; then, with includeDone, done ones by completion, newest first. */
export interface AgendaTasksQuery {
  projectId?: string;
  includeDone?: boolean;
  /** Case-insensitive match on title, location and notes. */
  query?: string;
}

export type AgendaImportAction = 'create' | 'update' | 'skip';

export interface AgendaImportRequest {
  /** Exactly one of text and url. */
  text?: string;
  /** http(s) or webcal; fetched by the server. */
  url?: string;
  /** Files every imported item under this project; null = none; absent = the file's own project hint. */
  projectId?: string | null;
  /** Default true: skip items and series that ended before now. */
  onlyFuture?: boolean;
  /** Default true: entries without alarms get the default reminders of their kind. */
  useDefaultReminders?: boolean;
  /** Default 'update': an entry whose UID matches an existing item replaces it. */
  onConflict?: 'update' | 'skip';
  dryRun?: boolean;
}

export interface AgendaImportResult {
  dryRun: boolean;
  total: number;
  created: number;
  updated: number;
  skipped: number;
  events: number;
  tasks: number;
  repeating: number;
  /** Server locale, at most 50. */
  warnings: string[];
  /** The first 20 entries and what the import does with each. */
  preview: { title: string; kind: AgendaKind; start?: string; timezone?: string; repeating: boolean; action: AgendaImportAction }[];
}

export interface AgendaExportRequest {
  projectId?: string;
  ids?: string[];
}

export interface AgendaExportResult {
  filename: string;
  text: string;
  count: number;
}
