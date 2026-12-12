import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import type { Lang } from '@/i18n';

const h = vi.hoisted(() => ({ lang: 'en' as 'en' | 'zh' }));
vi.mock('@/i18n', async () => {
  const actual = await vi.importActual<typeof import('@/i18n')>('@/i18n');
  const vocab = () => actual.pickVocab(h.lang);
  return { ...actual, useLang: () => h.lang, useLangOptional: () => h.lang, useVocab: vocab, useVocabOptional: vocab };
});

import { AgendaRepeatFields } from './AgendaRepeatFields';
import type { RepeatForm } from './agenda-rules-vm';

const weekly: RepeatForm = { preset: 'custom', interval: 1, unit: 'weekly', weekdays: [1], end: 'never', until: '', count: 10 };

function pills(lang: Lang): { text: string; label: string }[] {
  h.lang = lang;
  let root!: ReactTestRenderer;
  act(() => {
    root = create(<AgendaRepeatFields repeat={weekly} startDate="2026-12-14" errors={[]} onChange={() => {}} />);
  });
  const row = root.root.find((node) => node.props['data-agenda-weekdays'] !== undefined);
  return row.findAllByType('button').map((button) => ({ text: String(button.props.children), label: button.props['aria-label'] }));
}

function trigger(repeat: RepeatForm): string {
  h.lang = 'en';
  let root!: ReactTestRenderer;
  act(() => {
    root = create(<AgendaRepeatFields repeat={repeat} startDate="2026-12-14" errors={[]} onChange={() => {}} />);
  });
  const button = root.root.find((node) => node.type === 'button' && node.props['data-agenda-repeat'] !== undefined);
  return button.findAllByType('span')[0].children.join('');
}

describe('repeat row', () => {
  it('names the rule on its menu button, and none in faint words', () => {
    expect(trigger({ ...weekly, preset: 'none' })).toBe('Does not repeat');
    expect(trigger({ ...weekly, preset: 'workdays', weekdays: [1, 2, 3, 4, 5] })).toMatch(/Weekdays/);
  });

  it('opens the custom fields only for a custom rule or one with an end', () => {
    const custom = (repeat: RepeatForm) => {
      let root!: ReactTestRenderer;
      act(() => { root = create(<AgendaRepeatFields repeat={repeat} startDate="2026-12-14" errors={[]} onChange={() => {}} />); });
      return root.root.findAll((node) => node.props['data-agenda-repeat-custom'] !== undefined).length;
    };
    expect(custom({ ...weekly, preset: 'weekly' })).toBe(0);
    expect(custom({ ...weekly, preset: 'weekly', end: 'count' })).toBe(1);
    expect(custom(weekly)).toBe(1);
  });
});

describe('weekday pills', () => {
  it('reads as one letter per day with the day named for assistive tech', () => {
    const en = pills('en');
    expect(en.map((p) => p.text).join('')).toBe('SMTWTFS');
    expect(en[1].label).toBe('Mon');
    const zh = pills('zh');
    expect(zh.map((p) => p.text).join('')).toBe('一二三四五六日');
    expect(zh[0].label).toBe('周一');
  });
});
