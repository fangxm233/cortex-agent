import { describe, expect, it } from 'vitest';
import { pickVocab } from '@/i18n';
import {
  IMPORT_NO_PROJECT, defaultImportForm, importError, importInput, importSummary, withFile, type ImportForm,
} from './agenda-import-vm';

const ICS = 'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n';

function form(over: Partial<ImportForm> = {}): ImportForm {
  return { ...defaultImportForm(), ...over };
}

describe('ICS import form', () => {
  it('defaults to future items, updates on conflict and default reminders', () => {
    expect(defaultImportForm()).toMatchObject({ source: 'file', onlyFuture: true, onConflict: 'update', useDefaultReminders: true });
  });

  it('maps a file with the project kept from the file', () => {
    expect(importInput(withFile(form(), 'cal.ics', ICS), true)).toEqual({
      text: ICS, onlyFuture: true, useDefaultReminders: true, onConflict: 'update', dryRun: true,
    });
  });

  it('maps a link with no project or one project', () => {
    const url = form({ source: 'url', url: ' webcal://example.com/cal.ics ', target: IMPORT_NO_PROJECT, onlyFuture: false, onConflict: 'skip' });
    expect(importInput(url, false)).toEqual({
      url: 'webcal://example.com/cal.ics', projectId: null, onlyFuture: false, useDefaultReminders: true,
      onConflict: 'skip', dryRun: false,
    });
    expect(importInput({ ...url, target: 'atlas', useDefaultReminders: false }, true))
      .toMatchObject({ projectId: 'atlas', useDefaultReminders: false, dryRun: true });
  });

  it('sends only the chosen source', () => {
    const both = withFile(form({ url: 'https://example.com/a.ics' }), 'cal.ics', ICS);
    expect(importInput(both, true)).not.toHaveProperty('url');
    expect(importInput({ ...both, source: 'url' }, true)).not.toHaveProperty('text');
  });

  it('holds back a missing or unusable source', () => {
    expect(importError(form())).toBe('source');
    expect(importError(form({ source: 'url', url: 'ftp://example.com/a.ics' }))).toBe('url');
    expect(importError(form({ source: 'url', url: 'not a link' }))).toBe('url');
    expect(importError(withFile(form(), 'big.ics', 'x'.repeat(5 * 1024 * 1024 + 1)))).toBe('tooLarge');
    expect(importInput(form(), true)).toBeNull();
  });
});

describe('import summary', () => {
  const result = { total: 5, events: 2, deadlines: 1, milestones: 2, repeating: 1 };

  it('counts each kind, milestones whenever the server reports them', () => {
    expect(importSummary(result, pickVocab('en'))).toBe('5 items · 2 events · 1 deadlines · 2 milestones · 1 repeating');
    expect(importSummary({ ...result, milestones: 0 }, pickVocab('zh'))).toBe('共 5 项 · 事件 2 · 截止 1 · 节点 0 · 重复 1');
    expect(importSummary({ ...result, milestones: undefined }, pickVocab('en'))).toBe('5 items · 2 events · 1 deadlines · 1 repeating');
  });
});
