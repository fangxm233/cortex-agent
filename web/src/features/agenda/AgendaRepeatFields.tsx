import { DateField } from '@/design';
import { useLang, useVocab, type Vocab } from '@/i18n';
import type { AgendaFreq } from './agenda-types';
import {
  REPEAT_ENDS, REPEAT_PRESETS, REPEAT_UNITS, repeatFromForm, repeatSummary, toggleWeekday,
  type FormError, type RepeatEnd, type RepeatForm, type RepeatPreset,
} from './agenda-form-vm';
import { weekStartFor } from './agenda-vm';
import { ChoiceField, Field, NumberField, TogglePill, useCellStyle } from './agenda-field-kit';

// Repeat rule controls: a preset select, "every N <unit>" for custom, weekday pills for weekly,
// and how the rule ends. The rule reads back in words underneath.

const PRESET_KEY: Record<RepeatPreset, keyof Vocab> = {
  none: 'agRepeatNone', daily: 'agRepeatDaily', weekly: 'agRepeatWeekly', monthly: 'agRepeatMonthly',
  yearly: 'agRepeatYearly', custom: 'agRepeatCustom',
};
const UNIT_KEY: Record<AgendaFreq, keyof Vocab> = {
  daily: 'agUnitDays', weekly: 'agUnitWeeks', monthly: 'agUnitMonths', yearly: 'agUnitYears',
};
const END_KEY: Record<RepeatEnd, keyof Vocab> = { never: 'agEndNever', until: 'agEndUntil', count: 'agEndCount' };

export interface AgendaRepeatFieldsProps {
  repeat: RepeatForm;
  startDate: string;
  errors: FormError[];
  onChange: (repeat: RepeatForm) => void;
}

function Weekdays({ repeat, onChange }: Pick<AgendaRepeatFieldsProps, 'repeat' | 'onChange'>) {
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

function EveryRow({ repeat, onChange }: Pick<AgendaRepeatFieldsProps, 'repeat' | 'onChange'>) {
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

function EndRow({ repeat, onChange }: Pick<AgendaRepeatFieldsProps, 'repeat' | 'onChange'>) {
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

const REPEAT_ERROR_KEY: Partial<Record<FormError, keyof Vocab>> = {
  interval: 'agErrInterval', weekdays: 'agErrWeekdays', until: 'agErrUntil', count: 'agErrCount',
};

export function AgendaRepeatFields({ repeat, startDate, errors, onChange }: AgendaRepeatFieldsProps): JSX.Element {
  const L = useVocab();
  const weekly = repeat.preset === 'weekly' || (repeat.preset === 'custom' && repeat.unit === 'weekly');
  const error = errors.map((e) => REPEAT_ERROR_KEY[e]).find(Boolean);
  const summary = repeatSummary(repeatFromForm(repeat), startDate, L);
  return (
    <Field label={L.agRepeat} field="repeat" error={error ? L[error] : null}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
        <ChoiceField label={L.agRepeat} field="repeat-preset" value={repeat.preset}
          options={REPEAT_PRESETS.map((preset) => ({ value: preset, label: L[PRESET_KEY[preset]] }))}
          onChange={(preset) => onChange({ ...repeat, preset })} />
        {repeat.preset === 'custom' && <EveryRow repeat={repeat} onChange={onChange} />}
        {weekly && <Weekdays repeat={repeat} onChange={onChange} />}
        {repeat.preset !== 'none' && <EndRow repeat={repeat} onChange={onChange} />}
        {summary && <div data-agenda-repeat-summary style={{ fontSize: 12, color: 'var(--proto-muted)' }}>{summary}</div>}
      </div>
    </Field>
  );
}
