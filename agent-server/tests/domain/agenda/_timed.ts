// Narrowing for tests that work with timed items only: fails the test on a memo instead of casting.
import type { AgendaItem, AgendaTimedItem } from '../../../src/core/types/agenda.js';
import { isTimed } from '../../../src/domain/agenda/agenda-validate.js';
import type { IcsDraft, IcsTimedDraft } from '../../../src/domain/agenda/ics-import.js';

export function timed(item: AgendaItem | undefined): AgendaTimedItem {
  if (!item || !isTimed(item)) throw new Error(`expected a timed item, got ${item?.kind ?? 'nothing'}`);
  return item;
}

export function timedDrafts(drafts: IcsDraft[]): IcsTimedDraft[] {
  return drafts.map((d) => {
    if (d.kind === 'memo') throw new Error(`unexpected memo ${d.icsUid}`);
    return d;
  });
}
