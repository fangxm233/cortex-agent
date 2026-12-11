// Agenda DTOs come from the server's ui-service contract. The ICS import types below mirror the
// shared contract until the server ships `agenda.importIcs`.

import type { AgendaKind } from '@cortex-agent/ui-contract';

export type {
  AgendaKind, AgendaStatus, AgendaFreq, AgendaScope, AgendaRepeat, AgendaOverride, AgendaCreatedBy,
  AgendaSettings, AgendaSettingsPatch, AgendaReminderFired, AgendaItemInput, AgendaPatch, AgendaUpdateInput,
  AgendaItemInfo, AgendaOccurrenceInfo, AgendaListResult,
} from '@cortex-agent/ui-contract';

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
