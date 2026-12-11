import { act, create } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import { SegmentedControl } from './SegmentedControl';

const options = [{ value: 'month', label: 'M' }, { value: 'list', label: 'L' }] as const;

describe('SegmentedControl', () => {
  it('lifts the selected option and reports picks', () => {
    const onChange = vi.fn();
    const view = create(<SegmentedControl value="list" options={options} onChange={onChange} optionDataAttr="data-view" />);
    const [month, list] = view.root.findAllByType('button');
    expect(list.props['aria-pressed']).toBe(true);
    expect(list.props.style).toMatchObject({ background: 'var(--segment-active-bg)' });
    expect(month.props['data-view']).toBe('month');
    act(() => month.props.onClick());
    expect(onChange).toHaveBeenCalledWith('month');
  });

  it('ignores clicks when disabled', () => {
    const view = create(<SegmentedControl value="list" options={options} onChange={vi.fn()} disabled />);
    expect(view.root.findAllByType('button').every((b) => b.props.onClick === undefined && b.props.disabled)).toBe(true);
  });
});
