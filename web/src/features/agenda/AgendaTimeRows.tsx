import { useState, type CSSProperties } from 'react';
import { TimezoneSelect } from '@/design';
import { MENU_FOCUS } from '@/design/MenuChrome';
import { fmt, useVocab, type Vocab } from '@/i18n';
import { clockKey, deviceTimeZone, parseDateKey, zonedDateKey, zonedOffsetEqual, zonedParts, zonedToEpoch } from '@/lib/zoned-time';
import type { AgendaSettings } from './agenda-types';
import { TASK_DUE_TIME, changeStart, setHasEnd, setUndated, type AgendaForm } from './agenda-form-vm';
import { dateLabel, zoneShortName } from './agenda-vm';
import { useFieldVariant } from './agenda-field-kit';
import { PropRow, RowNote, RowSwitch } from './agenda-editor-kit';
import { ClockGlyph, CloseGlyph, DateGlyph, GlobeGlyph } from './AgendaGlyphs';
import { DateToken, TimeToken } from './AgendaPickers';

// The editor's "when" rows. An event: `Mon, Dec 14  10:00 → 11:00` with an All day switch; a task:
// `Due Dec 14  23:59` with a No date switch. Under it the zone: faint "Local time (Denver)" when
// the item is in the device's zone, else the zone and what the time is here; a click swaps in
// the zone picker.

export interface TimeRowsProps {
  form: AgendaForm;
  settings?: AgendaSettings;
  onChange: (form: AgendaForm) => void;
  startError: string | null;
  endError: string | null;
  zoneError: string | null;
}

const FAINT_BUTTON: CSSProperties = {
  border: 0, padding: '3px 4px', borderRadius: 6, background: 'transparent', font: 'inherit', fontSize: 12.5,
  color: 'var(--proto-faint)', cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 4,
};

function useTokenStyle(): CSSProperties | undefined {
  return useFieldVariant() === 'mobile' ? { height: 32, padding: '0 10px', fontSize: 15 } : undefined;
}

function StartTokens({ form, onChange }: Pick<TimeRowsProps, 'form' | 'onChange'>) {
  const L = useVocab();
  const style = useTokenStyle();
  return <>
    <DateToken value={form.startDate} label={L.agPickDate} token="start-date" style={style}
      onChange={(date) => onChange(changeStart(form, date, form.startTime))}>{dateLabel(form.startDate, L)}</DateToken>
    {!form.allDay && <TimeToken value={form.startTime} label={L.agPickTime} token="start-time" style={style}
      onChange={(time) => onChange(changeStart(form, form.startDate, time))}>{form.startTime}</TimeToken>}
  </>;
}

/** `→ 11:00`, the end date too when it is another day (or the event is all day); a faint date
 *  button reaches the end date of a same-day timed event. */
function EndTokens({ form, onChange }: Pick<TimeRowsProps, 'form' | 'onChange'>) {
  const L = useVocab();
  const style = useTokenStyle();
  if (!form.hasEnd) {
    return <button type="button" data-agenda-add-end className={`${MENU_FOCUS} hover:text-proto-ink`} style={FAINT_BUTTON} onClick={() => onChange(setHasEnd(form, true))}>→ {L.agAddEnd}</button>;
  }
  const showDate = form.allDay || form.endDate !== form.startDate;
  const pickDate = (endDate: string) => onChange({ ...form, endDate });
  return <>
    <span aria-hidden="true" style={{ color: 'var(--proto-faint)' }}>→</span>
    {showDate && <DateToken value={form.endDate} label={L.agPickEndDate} token="end-date" style={style} onChange={pickDate}>{dateLabel(form.endDate, L)}</DateToken>}
    {!form.allDay && <TimeToken value={form.endTime} label={L.agPickEndTime} token="end-time" style={style}
      onChange={(endTime) => onChange({ ...form, endTime })}>{form.endTime}</TimeToken>}
    {!showDate && <DateToken value={form.endDate} label={L.agPickEndDate} token="end-date" onChange={pickDate}
      style={{ ...style, background: 'transparent', color: 'var(--proto-faint)', padding: '0 4px' }}><DateGlyph size={12} /></DateToken>}
    <button type="button" aria-label={L.agRemoveEnd} title={L.agRemoveEnd} data-agenda-remove-end className={`${MENU_FOCUS} hover:text-proto-ink`}
      style={FAINT_BUTTON} onClick={() => onChange(setHasEnd(form, false))}><CloseGlyph size={9} /></button>
  </>;
}

function EventTime({ form, onChange }: Pick<TimeRowsProps, 'form' | 'onChange'>) {
  const L = useVocab();
  return (
    <PropRow icon={<ClockGlyph />} field="time">
      <StartTokens form={form} onChange={onChange} />
      <EndTokens form={form} onChange={onChange} />
      <RowSwitch field="all-day" label={L.agAllDay} checked={form.allDay} onChange={(allDay) => onChange({ ...form, allDay })} />
    </PropRow>
  );
}

function TaskTime({ form, settings, onChange }: Pick<TimeRowsProps, 'form' | 'settings' | 'onChange'>) {
  const L = useVocab();
  const addTime = () => onChange({ ...form, allDay: false, startTime: TASK_DUE_TIME });
  return (
    <PropRow icon={<ClockGlyph />} field="time">
      <span style={{ color: form.undated ? 'var(--proto-faint)' : 'var(--proto-muted)' }}>{L.agDue}</span>
      {!form.undated && <StartTokens form={form} onChange={onChange} />}
      {!form.undated && form.allDay && <button type="button" data-agenda-add-time className={`${MENU_FOCUS} hover:text-proto-ink`} style={FAINT_BUTTON}
        onClick={addTime}>+ {L.agPickTime}</button>}
      <RowSwitch field="no-date" label={L.agNoDate} checked={form.undated} onChange={(undated) => onChange(setUndated(form, undated, settings))} />
    </PropRow>
  );
}

/** `Local 4月17日 04:59`: the start as the device sees it; '' for an all-day item or an unreadable start. */
export function localWhen(form: AgendaForm, displayZone: string, L: Vocab): string {
  if (form.allDay || !parseDateKey(form.startDate)) return '';
  const at = zonedToEpoch(form.startDate, form.startTime, form.timezone);
  if (!Number.isFinite(at)) return '';
  const date = parseDateKey(zonedDateKey(at, displayZone));
  const day = date ? fmt(L.timeMonthDay, { month: L.timeMonths.split(',')[date.month - 1], day: date.day }) : '';
  return fmt(L.agLocalAt, { when: `${day} ${clockKey(zonedParts(at, displayZone))}` });
}

function ZoneRow({ form, settings, onChange, error }: Pick<TimeRowsProps, 'form' | 'settings' | 'onChange'> & { error: string | null }) {
  const L = useVocab();
  const [picking, setPicking] = useState(false);
  const displayZone = deviceTimeZone();
  const local = form.timezone === displayZone;
  const at = zonedToEpoch(form.startDate, form.startTime || '00:00', form.timezone);
  const sameClock = local || (Number.isFinite(at) && zonedOffsetEqual(at, form.timezone, displayZone));
  if (picking || error) {
    return <PropRow icon={<GlobeGlyph />} field="timezone">
      <div style={{ flex: 1, minWidth: 0 }}>
        <TimezoneSelect value={form.timezone} defaultTimeZone={settings?.defaultTimezone} aria-label={L.agTimezone}
          onValueChange={(timezone) => { onChange({ ...form, timezone }); setPicking(false); }} />
      </div>
    </PropRow>;
  }
  return (
    <PropRow icon={<GlobeGlyph />} field="timezone">
      <button type="button" data-agenda-zone className={`${MENU_FOCUS} hover:bg-proto-line-2`} onClick={() => setPicking(true)}
        style={{ ...FAINT_BUTTON, margin: '0 -4px', fontSize: 'inherit', color: local ? 'var(--proto-faint)' : 'var(--proto-ink-2)' }}>
        {local ? fmt(L.agLocalTime, { zone: zoneShortName(displayZone, L) }) : zoneShortName(form.timezone, L)}
      </button>
      {!sameClock && <span data-agenda-local-when style={{ marginLeft: 'auto', fontSize: 12, color: 'var(--proto-faint)', fontVariantNumeric: 'tabular-nums' }}>
        {localWhen(form, displayZone, L)}
      </span>}
    </PropRow>
  );
}

export function AgendaTimeRows({ form, settings, onChange, startError, endError, zoneError }: TimeRowsProps): JSX.Element {
  const timeError = startError ?? endError;
  return <>
    {form.kind === 'event' ? <EventTime form={form} onChange={onChange} /> : <TaskTime form={form} settings={settings} onChange={onChange} />}
    {timeError && <RowNote>{timeError}</RowNote>}
    {!form.undated && <ZoneRow form={form} settings={settings} onChange={onChange} error={zoneError} />}
    {zoneError && <RowNote>{zoneError}</RowNote>}
  </>;
}
