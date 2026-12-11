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
import type { RepeatForm } from './agenda-form-vm';

const weekly: RepeatForm = { preset: 'weekly', interval: 1, unit: 'weekly', weekdays: [1], end: 'never', until: '', count: 10 };

function pills(lang: Lang): { text: string; label: string }[] {
  h.lang = lang;
  let root!: ReactTestRenderer;
  act(() => {
    root = create(<AgendaRepeatFields repeat={weekly} startDate="2026-12-14" errors={[]} onChange={() => {}} />);
  });
  const row = root.root.find((node) => node.props['data-agenda-weekdays'] !== undefined);
  return row.findAllByType('button').map((button) => ({ text: String(button.props.children), label: button.props['aria-label'] }));
}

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
