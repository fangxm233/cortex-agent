// Agenda DTOs as the server's ui-service declares them (mirrors the shared contract until the
// server types land in @cortex-agent/ui-contract).

export type AgendaKind = 'event' | 'deadline';
export type AgendaStatus = 'open' | 'done';
export type AgendaFreq = 'daily' | 'weekly' | 'monthly' | 'yearly';
export type AgendaScope = 'this' | 'following' | 'all';

export interface AgendaRepeat {
  freq: AgendaFreq;
  interval: number;
  weekdays?: number[];
  until?: string;
  count?: number;
}

export interface AgendaOverride {
  start?: string; end?: string; title?: string; location?: string; notes?: string; status?: AgendaStatus;
}

export type AgendaCreatedBy = { type: 'user' } | { type: 'agent'; sessionId: string };

export interface AgendaItemInfo {
  id: string;
  kind: AgendaKind;
  title: string;
  allDay: boolean;
  start: string;
  end?: string;
  timezone: string;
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
  createdAt: number;
  updatedAt: number;
  repeatText?: string;
}

export interface AgendaOccurrenceInfo {
  itemId: string;
  occurrence: string;
  kind: AgendaKind;
  title: string;
  allDay: boolean;
  timezone: string;
  location?: string;
  projectId?: string;
  start: string;
  end?: string;
  startAt: number;
  endAt?: number;
  status: AgendaStatus;
  repeating: boolean;
  overdue: boolean;
}

export interface AgendaListResult {
  occurrences: AgendaOccurrenceInfo[];
  items: AgendaItemInfo[];
  overdue: AgendaOccurrenceInfo[];
}

export interface AgendaSettings {
  defaultTimezone: string;
  defaultReminders: { event: number[]; deadline: number[] };
  imReminders: boolean;
}

export interface AgendaReminderFired {
  id: string;
  itemId: string;
  occurrence: string;
  kind: AgendaKind;
  title: string;
  timezone: string;
  start: string;
  anchorAt: number;
  firedAt: number;
  minutesBefore: number;
  location?: string;
  projectId?: string;
}

export interface AgendaItemInput {
  kind: AgendaKind;
  title: string;
  allDay?: boolean;
  start: string;
  end?: string;
  timezone?: string;
  location?: string;
  projectId?: string;
  notes?: string;
  reminders?: number[];
  repeat?: AgendaRepeat | null;
}

export type AgendaPatch = Partial<AgendaItemInput> & { status?: AgendaStatus; wake?: null };

export interface AgendaUpdateInput {
  id: string;
  occurrence?: string;
  scope?: AgendaScope;
  patch: AgendaPatch;
}

export type AgendaConflict = 'update' | 'skip';

export interface AgendaImportInput {
  text?: string;
  url?: string;
  projectId?: string | null;
  onlyFuture?: boolean;
  useDefaultReminders?: boolean;
  onConflict?: AgendaConflict;
  dryRun?: boolean;
}

export interface AgendaImportPreviewRow {
  title: string;
  kind: AgendaKind;
  start: string;
  timezone: string;
  repeating: boolean;
  action: 'create' | 'update' | 'skip';
}

export interface AgendaImportResult {
  dryRun: boolean;
  total: number;
  created: number;
  updated: number;
  skipped: number;
  events: number;
  deadlines: number;
  repeating: number;
  warnings: string[];
  preview: AgendaImportPreviewRow[];
}
