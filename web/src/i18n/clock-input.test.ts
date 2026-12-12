import { describe, expect, it } from 'vitest';
import { clockSlots, parseClockInput } from './clock-input';

describe('clock input', () => {
  it('offers quarter-hour slots through the day', () => {
    const slots = clockSlots();
    expect(slots).toHaveLength(96);
    expect(slots.slice(0, 3)).toEqual(['00:00', '00:15', '00:30']);
    expect(slots.at(-1)).toBe('23:45');
  });

  it('reads what people type', () => {
    const cases: [string, string | null][] = [
      ['9', '09:00'], ['09:30', '09:30'], ['930', '09:30'], ['2359', '23:59'], ['21.15', '21:15'], ['9:5', '09:05'],
      ['9pm', '21:00'], ['12am', '00:00'], ['12 pm', '12:00'], ['9:30 AM', '09:30'], ['下午3点', '15:00'], ['上午10:30', '10:30'],
      ['15点20', '15:20'], ['24:00', null], ['9:75', null], ['13pm', null], ['abc', null], ['', null],
    ];
    for (const [text, clock] of cases) expect([text, parseClockInput(text)]).toEqual([text, clock]);
  });
});
