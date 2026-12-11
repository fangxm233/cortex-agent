// Wire schemas for `agenda.*`. Shape checks only; the agenda service owns the semantic checks
// (real dates, known zones, limits) and answers them with localized errors.
//
// The server compiles without strictNullChecks, so a schema's inferred type would reach the web with
// its `| null` erased. The nullable inputs are therefore typed by the declared contract types, which
// the emitted declarations reference by name, nulls intact.
import { z } from 'zod';
import type { AgendaImportRequest, AgendaItemInput, AgendaSettingsPatch, AgendaUpdateInput } from '@core/types/agenda.js';

const kind = z.enum(['event', 'deadline', 'milestone', 'memo']);
const scope = z.enum(['this', 'following', 'all']);
const clearable = z.string().nullable();

const repeat = z.object({
  freq: z.enum(['daily', 'weekly', 'monthly', 'yearly']),
  interval: z.number().int(),
  weekdays: z.array(z.number().int()).optional(),
  until: z.string().optional(),
  count: z.number().int().optional(),
});

const itemFields = {
  kind,
  title: z.string(),
  allDay: z.boolean().optional(),
  // Every kind but a memo needs one; the service says which is missing.
  start: z.string().optional(),
  end: clearable.optional(),
  timezone: z.string().optional(),
  location: clearable.optional(),
  projectId: clearable.optional(),
  notes: clearable.optional(),
  reminders: z.array(z.number().int()).optional(),
  repeat: repeat.nullable().optional(),
};

export const agendaListInput = z.object({
  from: z.number(),
  to: z.number(),
  projectId: z.string().optional(),
  includeDone: z.boolean().optional(),
});

export const agendaGetInput = z.object({ id: z.string().min(1) });

export const agendaMemosInput = z.object({
  projectId: z.string().optional(),
  includeDone: z.boolean().optional(),
  query: z.string().optional(),
});

export const agendaSettingsInput = z.object({});

export const agendaRecentRemindersInput = z.object({ since: z.number() });

export const agendaAddInput: z.ZodType<AgendaItemInput, AgendaItemInput> = z.object(itemFields);

export const agendaUpdateInput: z.ZodType<AgendaUpdateInput, AgendaUpdateInput> = z.object({
  id: z.string().min(1),
  occurrence: z.string().optional(),
  scope: scope.optional(),
  patch: z.object({
    ...itemFields,
    kind: kind.optional(),
    title: z.string().optional(),
    status: z.enum(['open', 'done']).optional(),
    wake: z.null().optional(),
  }),
});

export const agendaRemoveInput = z.object({
  id: z.string().min(1),
  occurrence: z.string().optional(),
  scope: scope.optional(),
});

export const agendaUpdateSettingsInput: z.ZodType<AgendaSettingsPatch, AgendaSettingsPatch> = z.object({
  defaultTimezone: z.string().optional(),
  defaultReminders: z.object({
    event: z.array(z.number().int()),
    deadline: z.array(z.number().int()),
    milestone: z.array(z.number().int()),
  }).partial().optional(),
  imReminders: z.boolean().optional(),
});

export const agendaExportIcsInput = z.object({
  projectId: z.string().optional(),
  ids: z.array(z.string()).optional(),
});

export const agendaImportIcsInput: z.ZodType<AgendaImportRequest, AgendaImportRequest> = z.object({
  text: z.string().optional(),
  url: z.string().optional(),
  projectId: z.string().nullable().optional(),
  onlyFuture: z.boolean().optional(),
  useDefaultReminders: z.boolean().optional(),
  onConflict: z.enum(['update', 'skip']).optional(),
  dryRun: z.boolean().optional(),
});
