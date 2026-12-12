// Narrowing for tests that work with dated items only: fails the test on an undated task instead of
// casting.
import type { AgendaDatedItem, AgendaItem } from '../../../src/core/types/agenda.js';
import { isDated } from '../../../src/domain/agenda/agenda-validate.js';
import { isDatedDraft, type IcsDatedDraft, type IcsDraft } from '../../../src/domain/agenda/ics-import.js';

export function dated(item: AgendaItem | undefined): AgendaDatedItem {
  if (!item || !isDated(item)) throw new Error(`expected a dated item, got ${item ? 'an undated task' : 'nothing'}`);
  return item;
}

export function datedDrafts(drafts: IcsDraft[]): IcsDatedDraft[] {
  return drafts.map((d) => {
    if (!isDatedDraft(d)) throw new Error(`unexpected undated task ${d.icsUid}`);
    return d;
  });
}
