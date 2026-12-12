import { ActionMenu, DateField } from '@/design';
import { useLang, useVocab, type Vocab } from '@/i18n';
import type { AgendaFreq } from './agenda-types';
import type { FormError } from './agenda-form-vm';
import {
  REPEAT_ENDS, REPEAT_PRESETS, REPEAT_UNITS, pickRepeat, repeatFromForm, repeatPresetLabel, repeatSummary, toggleWeekday,
  type RepeatEnd, type RepeatForm,
} from './agenda-rules-vm';
import { weekStartFor } from './agenda-vm';
import { ChoiceField, NumberField, TogglePill, useCellStyle } from './agenda-field-kit';
import { MenuText, PropRow, RowNote } from './agenda-editor-kit';
import { RepeatGlyph } from './AgendaGlyphs';

// The repeat row: a menu of presets named for the item's date (Every day, Every Monday, Workdays,
// Monthly on day 14, Every year, Custom…). Custom opens "every N <unit>", the weekdays for a weekly
// rule, and how the rule ends; a saved rule with an end shows its end too.

const UNIT_KEY: Record<AgendaFreq, keyof Vocab> = {
  daily: 'agUnitDays', weekly: 'agUnitWeeks', monthly: 'agUnitMonths', yearly: 'agUnitYears',
};
const END_KEY: Record<RepeatEnd, keyof Vocab> = { never: 'agEndNever', until: 'agEndUntil', count: 'agEndCount' };
const REPEAT_ERROR_KEY: Partial<Record<FormError, keyof Vocab>> = {
  interval: 'agErrInterval', weekdays: 'agErrWeekdays', until: 'agErrUntil', count: 'agErrCount',
};

export interface AgendaRepeatFieldsProps {
  repeat: RepeatForm;
  startDate: string;
  errors: FormError[];
  onChange: (repeat: RepeatForm) => void;
}

type Part = Pick<AgendaRepeatFieldsProps, 'repeat' | 'onChange'>;

function Weekdays({ repeat, onChange }: Part) {
  const L = useVocab();
  const names = L.agWeekdaysShort.split(',');
  const letters = L.agWeekdaysNarrow.split(',');
  const start = weekStartFor(useLang());
  return (
    <div data-agenda-weekdays style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
      {Array.from({ length: 7 }, (_, i) => (start + i) % 7).map((day) => (
        <TogglePill key={day} round on={repeat.weekdays.includes(day)} label={names[day]}
          onClick={() => onChange(toggleWeekday(repeat, day))}>{letters[day]}</TogglePill>
      ))}
    </div>
  );
}

function EveryRow({ repeat, onChange }: Part) {
  const L = useVocab();
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
      <span style={{ fontSize: 12.5, color: 'var(--proto-muted)' }}>{L.agEvery}</span>
      <NumberField label={L.agEvery} value={repeat.interval} onChange={(interval) => onChange({ ...repeat, interval })} />
      <ChoiceField label={L.agEvery} field="repeat-unit" value={repeat.unit} style={{ flex: 1 }}
        options={REPEAT_UNITS.map((unit) => ({ value: unit, label: L[UNIT_KEY[unit]] }))}
        onChange={(unit) => onChange({ ...repeat, unit })} />
    </div>
  );
}

function EndRow({ repeat, onChange }: Part) {
  const L = useVocab();
  const cellStyle = useCellStyle();
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
      <ChoiceField label={L.agEnds} field="repeat-end" value={repeat.end} style={{ width: 112, flex: 'none' }}
        options={REPEAT_ENDS.map((end) => ({ value: end, label: L[END_KEY[end]] }))}
        onChange={(end) => onChange({ ...repeat, end })} />
      {repeat.end === 'until' && <DateField aria-label={L.agEndUntil} value={repeat.until} cellStyle={{ ...cellStyle, flex: 1 }}
        onValueChange={(until) => onChange({ ...repeat, until })} />}
      {repeat.end === 'count' && <>
        <NumberField label={L.agEndCount} value={repeat.count} width={64} onChange={(count) => onChange({ ...repeat, count })} />
        <span style={{ fontSize: 12.5, color: 'var(--proto-muted)' }}>{L.agTimes}</span>
      </>}
    </div>
  );
}

/** The custom rule's fields, under the row. */
function CustomFields({ repeat, onChange }: Part) {
  const custom = repeat.preset === 'custom';
  const weekly = custom && repeat.unit === 'weekly';
  return (
    <div data-agenda-repeat-custom style={{ display: 'flex', flexDirection: 'column', gap: 7, padding: '2px 0 6px 26px' }}>
      {custom && <EveryRow repeat={repeat} onChange={onChange} />}
      {weekly && <Weekdays repeat={repeat} onChange={onChange} />}
      <EndRow repeat={repeat} onChange={onChange} />
    </div>
  );
}

export function AgendaRepeatFields({ repeat, startDate, errors, onChange }: AgendaRepeatFieldsProps): JSX.Element {
  const L = useVocab();
  const error = errors.map((e) => REPEAT_ERROR_KEY[e]).find(Boolean);
  const none = repeat.preset === 'none';
  const label = none ? L.agRepeatNone : repeatSummary(repeatFromForm(repeat), startDate, L) || repeatPresetLabel(repeat.preset, startDate, L);
  const items = REPEAT_PRESETS.map((preset) => ({
    key: preset, label: repeatPresetLabel(preset, startDate, L), checked: preset === repeat.preset,
    separated: preset === 'custom', onSelect: () => onChange(pickRepeat(repeat, preset, startDate)),
  }));
  return <>
    <PropRow icon={<RepeatGlyph size={14} />} field="repeat">
      <ActionMenu label={L.agRepeat} items={items} width={230} align="start" layer="modal"
        trigger={<MenuText aria-label={L.agRepeat} data-agenda-repeat placeholder={none}>{label}</MenuText>} />
    </PropRow>
    {!none && (repeat.preset === 'custom' || repeat.end !== 'never') && <CustomFields repeat={repeat} onChange={onChange} />}
    {error && <RowNote>{L[error]}</RowNote>}
  </>;
}
