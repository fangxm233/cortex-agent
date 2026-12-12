// Typed times for the time picker: what a person types ("9", "930", "9:30", "21.15", "9pm",
// "下午3点") read as a 24-hour 'HH:mm', and the list of slots the picker offers. It knows each
// language's words for morning and afternoon, so it lives with the vocab.

const pad = (n: number) => String(n).padStart(2, '0');

/** Every `step` minutes from 00:00: '00:00', '00:15', … '23:45'. */
export function clockSlots(step = 15): string[] {
  return Array.from({ length: Math.floor(1440 / step) }, (_, i) => `${pad(Math.floor((i * step) / 60))}:${pad((i * step) % 60)}`);
}

const MERIDIEM_RE = /^(.*?)\s*(am|a|pm|p|上午|早上|凌晨|下午|晚上|中午)?$/i;
const AFTERNOON = new Set(['pm', 'p', '下午', '晚上', '中午']);
const MORNING = new Set(['am', 'a', '上午', '早上', '凌晨']);

function splitDigits(body: string): [number, number] | null {
  const parts = /^(\d{1,2})(?:[:：.h点时]\s*(\d{1,2})?)?\s*(?:分|m)?$/.exec(body);
  if (parts) return [Number(parts[1]), Number(parts[2] ?? 0)];
  const packed = /^(\d{3,4})$/.exec(body);
  if (!packed) return null;
  const digits = packed[1];
  return [Number(digits.slice(0, -2)), Number(digits.slice(-2))];
}

function withMeridiem(hour: number, word: string | undefined): number | null {
  if (!word) return hour;
  const mark = word.toLowerCase();
  if (hour < 1 || hour > 12) return MORNING.has(mark) && hour === 0 ? 0 : null;
  if (AFTERNOON.has(mark)) return hour === 12 ? 12 : hour + 12;
  return hour === 12 ? 0 : hour;
}

/** The 'HH:mm' a typed time means, or null when it is not one. */
export function parseClockInput(text: string): string | null {
  const leading = /^(上午|早上|凌晨|下午|晚上|中午)\s*(.*)$/.exec(text.trim());
  const flipped = leading ? `${leading[2]}${leading[1]}` : text.trim();
  const match = MERIDIEM_RE.exec(flipped);
  const split = match ? splitDigits(match[1].trim()) : null;
  if (!match || !split) return null;
  const hour = withMeridiem(split[0], match[2]);
  const minute = split[1];
  if (hour === null || hour > 23 || minute > 59) return null;
  return `${pad(hour)}:${pad(minute)}`;
}
