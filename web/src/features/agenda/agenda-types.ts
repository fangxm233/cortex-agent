// Agenda DTOs come from the server's ui-service contract.

import type { AgendaImportRequest } from '@cortex-agent/ui-contract';

export type {
  AgendaKind, AgendaTimedKind, AgendaMemosQuery, AgendaStatus, AgendaFreq, AgendaScope, AgendaRepeat, AgendaOverride, AgendaCreatedBy,
  AgendaSettings, AgendaSettingsPatch, AgendaReminderFired, AgendaItemInput, AgendaPatch, AgendaUpdateInput,
  AgendaItemInfo, AgendaOccurrenceInfo, AgendaListResult,
  AgendaImportRequest, AgendaImportResult, AgendaImportAction, AgendaExportRequest, AgendaExportResult,
} from '@cortex-agent/ui-contract';

export type AgendaConflict = NonNullable<AgendaImportRequest['onConflict']>;
