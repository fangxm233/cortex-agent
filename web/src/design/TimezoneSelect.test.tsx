import { useState } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@radix-ui/react-popover', () => {
  const part = (name: string) => ({ children, ...props }: any) => <div data-part={name} {...props}>{children}</div>;
  return { Root: part('root'), Anchor: part('anchor'), Portal: part('portal'), Content: part('content') };
});

vi.mock('@/lib/zoned-time', async () => ({
  ...(await vi.importActual<typeof import('@/lib/zoned-time')>('@/lib/zoned-time')),
  deviceTimeZone: () => 'America/Denver',
}));

import { LangProvider } from '@/i18n';
import { TimezoneSelect } from './TimezoneSelect';

function Fixture({ change }: { change: (zone: string) => void }) {
  const [value, setValue] = useState('America/Denver');
  return <LangProvider><TimezoneSelect value={value} defaultTimeZone="Asia/Shanghai"
    onValueChange={(zone) => { setValue(zone); change(zone); }} /></LangProvider>;
}

const input = (view: ReactTestRenderer) => view.root.findByType('input');
const rows = (view: ReactTestRenderer) => view.root.findAllByProps({ role: 'option' }).map((r) => r.children.join(''));

describe('TimezoneSelect', () => {
  it('leads with the shortlist and names AoE', () => {
    const view = create(<Fixture change={vi.fn()} />);
    act(() => input(view).props.onFocus({}));
    expect(rows(view).slice(0, 4)).toEqual(['America/Denver', 'Asia/Shanghai', 'UTC', 'AoE (UTC−12)']);
  });

  it('commits only text that names a zone and restores on blur', () => {
    const change = vi.fn();
    const view = create(<Fixture change={change} />);
    act(() => input(view).props.onChange({ target: { value: 'tokyo' } }));
    expect(change).not.toHaveBeenCalled();
    expect(rows(view)).toContain('Asia/Tokyo');
    act(() => input(view).props.onChange({ target: { value: 'aoe (utc−12)' } }));
    expect(change).toHaveBeenLastCalledWith('Etc/GMT+12');
    act(() => input(view).props.onBlur({}));
    expect(input(view).props.value).toBe('AoE (UTC−12)');
  });
});
