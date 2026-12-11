// Agenda: dated items (events, deadlines and milestones) with reminders, and undated memos. Shared by
// the store, the domain, the event bus and the UI contract, so the shapes live in core.

/** The kinds on a calendar. A milestone is a point in time (a results date, an opening): no end, no
 *  done state, never overdue. */
export type AgendaTimedKind = 'event' | 'deadline' | 'milestone';
/** A memo is an undated note or to-do: no time, zone, reminders or repeat; it can be done. */
export type AgendaKind = AgendaTimedKind | 'memo';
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
  projectId?: string;
  notes?: string;
  /** Non-repeating items only; a repeating item's occurrences carry their own in `overrides`. */
  status: AgendaStatus;
  createdBy: AgendaCreatedBy;
  /** UID of the calendar file entry this item was imported from. */
  icsUid?: string;
  /** Always empty for a memo. */
  reminderState: Record<string, AgendaReminderState>;
  createdAt: number;
  updatedAt: number;
}

/** An event, deadline or milestone: an item on the calendar. */
export interface AgendaTimedItem extends AgendaItemBase {
  kind: AgendaTimedKind;
  allDay: boolean;
  /** Wall clock in `timezone`: 'YYYY-MM-DDTHH:mm', or 'YYYY-MM-DD' when allDay. */
  start: string;
  /** Events only. */
  end?: string;
  /** IANA zone; AoE is 'Etc/GMT+12'. */
  timezone: string;
  /** Epoch ms of the first occurrence. All-day: 00:00 of the date; endAt: 00:00 after the last day. */
  startAt: number;
  endAt?: number;
  location?: string;
  /** Minutes before the anchor; 0 = at the time. */
  reminders: number[];
  repeat?: AgendaRepeat;
  exdates?: string[];
  overrides?: Record<string, AgendaOverride>;
  wake?: { sessionId: string };
}

/** An undated note or to-do. */
export interface AgendaMemo extends AgendaItemBase {
  kind: 'memo';
  /** Set when marked done, cleared when reopened. */
  completedAt?: number;
}

/** A stored item. Narrow on `kind` before touching time fields: only timed items have them. */
export type AgendaItem = AgendaTimedItem | AgendaMemo;

export interface AgendaSettings {
  defaultTimezone: string;
  defaultReminders: { event: number[]; deadline: number[]; milestone: number[] };
  imReminders: boolean;
}

/** `agenda.updateSettings`: any subset, including one reminder list. */
export interface AgendaSettingsPatch {
  defaultTimezone?: string;
  defaultReminders?: { event?: number[]; deadline?: number[]; milestone?: number[] };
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
  /** Required for every kind but a memo, which has no time fields at all. */
  start?: string;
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

/** A partial update. `''` (or null) clears end/location/notes/projectId; `repeat: null` removes the
 *  rule. Scope `all` reads `start`/`end` as the series' own; scope `this` as the occurrence's. */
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

/** The series or single item as clients see it (no reminder bookkeeping). A memo has no `start`
 *  or `timezone`, `allDay: false` and `reminders: []`. */
export interface AgendaItemInfo {
  id: string;
  kind: AgendaKind;
  title: string;
  allDay: boolean;
  /** Absent only for a memo. */
  start?: string;
  end?: string;
  /** Absent only for a memo. */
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
  /** Memos only: when it was marked done. */
  completedAt?: number;
  /** Server-rendered rule in the server locale, e.g. "Every Mon, Wed". */
  repeatText?: string;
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
  /** Open deadline already past due (an all-day one once its date has ended). */
  overdue: boolean;
}

export interface AgendaListResult {
  occurrences: AgendaOccurrenceInfo[];
  /** Every item an occurrence above refers to. */
  items: AgendaItemInfo[];
  /** Open past-due deadlines regardless of range, newest first, at most 50. */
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

/** `agenda.memos`: open memos newest first, then (with includeDone) done ones by completion, newest first. */
export interface AgendaMemosQuery {
  projectId?: string;
  includeDone?: boolean;
  /** Case-insensitive match on title and notes. */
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
  deadlines: number;
  /** Always set by the server; optional for clients built before milestones. */
  milestones?: number;
  /** Always set by the server; optional for clients built before memos. */
  memos?: number;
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
