import { useMemo, useState, type CSSProperties } from 'react';
import { useVocabOptional } from '@/i18n';
import { allTimeZones, deviceTimeZone } from '@/lib/zoned-time';
import { Combobox } from './Combobox';
import { FIELD_INPUT_STYLE, FieldCell, type FieldSize } from './DateTimeFields';

// An IANA zone picker on the Combobox. The shortlist (this device, the caller's default, UTC, AoE)
// leads the list; typing searches every zone the runtime knows. Free text only commits once it
// names a zone; leaving the field puts back the committed zone.

export const AOE_TIME_ZONE = 'Etc/GMT+12';

export interface TimezoneSelectProps {
  value: string;
  onValueChange: (timeZone: string) => void;
  defaultTimeZone?: string;
  size?: FieldSize;
  disabled?: boolean;
  'aria-label'?: string;
  cellStyle?: CSSProperties;
}

function useZoneLabels(defaultTimeZone: string | undefined, aoeLabel: string) {
  return useMemo(() => {
    const shortlist = [deviceTimeZone(), defaultTimeZone, 'UTC', AOE_TIME_ZONE].filter((z): z is string => !!z);
    const zones = [...new Set([...shortlist, ...allTimeZones()])];
    const label = (zone: string) => (zone === AOE_TIME_ZONE ? aoeLabel : zone);
    const byText = new Map(zones.map((zone) => [label(zone).toLowerCase(), zone]));
    return { labels: zones.map(label), label, find: (text: string) => byText.get(text.trim().toLowerCase()) };
  }, [defaultTimeZone, aoeLabel]);
}

export function TimezoneSelect({
  value, onValueChange, defaultTimeZone, size, disabled, cellStyle, ...rest
}: TimezoneSelectProps): JSX.Element {
  const L = useVocabOptional();
  const zones = useZoneLabels(defaultTimeZone, L.agTzAoe);
  const [draft, setDraft] = useState<string | null>(null);
  const change = (text: string) => {
    setDraft(text);
    const zone = zones.find(text);
    if (zone && zone !== value) onValueChange(zone);
  };
  return (
    <FieldCell size={size} style={cellStyle}>
      <Combobox aria-label={rest['aria-label'] ?? L.agTimezone} value={draft ?? zones.label(value)} options={zones.labels}
        disabled={disabled} spellCheck={false} onValueChange={change} onBlur={() => setDraft(null)}
        style={FIELD_INPUT_STYLE} />
    </FieldCell>
  );
}
