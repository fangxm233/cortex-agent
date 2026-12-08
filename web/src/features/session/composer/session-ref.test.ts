import { describe, expect, it } from 'vitest';
import type { SessionInfo } from '@cortex-agent/ui-contract';
import { quoteMessage, splitQuote } from '@/features/session/transcript/message-quote';
import { sessionIdFromHref } from '@/lib/session-link';
import {
  findSessionRefTrigger, formatSessionRef, mergeSessionRefs, parseSessionRefLine, recentRefRows,
  removeSessionRefTrigger, sanitizeRefTitle, searchRefRows, splitSessionRefs, withSessionRefs,
  MAX_SESSION_REFS,
} from './session-ref';

const A = { sessionId: '0f3c2a1e-1111-4222-8333-944455556666', title: 'Quota gate design' };
const B = { sessionId: '9a1e7b2c-aaaa-4bbb-8ccc-ddddeeeeffff', title: 'Codex 限流排查' };

function session(sessionId: string, projectId: string, lastUsedAt: string, label: string | null = null): SessionInfo {
  return { sessionId, projectId, lastUsedAt, createdAt: lastUsedAt, label } as SessionInfo;
}

describe('session links', () => {
  it('accepts only the exact cortex://session/<id> form', () => {
    expect(sessionIdFromHref(`cortex://session/${A.sessionId}`)).toBe(A.sessionId);
    for (const href of ['cortex://session/', 'cortex://sessions/abc', 'cortex://session/abc/x',
      'CORTEX://session/abc', ' cortex://session/abc', 'cortex://session/a b', 'https://x/cortex://session/a']) {
      expect(sessionIdFromHref(href)).toBeNull();
    }
  });

  it('formats a reference as one markdown link line and parses it back', () => {
    const line = formatSessionRef(A);
    expect(line).toBe(`[Quota gate design](cortex://session/${A.sessionId})`);
    expect(parseSessionRefLine(`  ${line} `)).toEqual(A);
    expect(parseSessionRefLine(`see ${line}`)).toBeNull();
    expect(parseSessionRefLine(`${line} ${line}`)).toBeNull();
    expect(parseSessionRefLine('[x](https://example.com)')).toBeNull();
  });

  it('sanitizes titles: no brackets or newlines, capped, never empty', () => {
    expect(sanitizeRefTitle('a [draft]\nplan', A.sessionId)).toBe('a draft plan');
    expect(sanitizeRefTitle('path\\', A.sessionId)).toBe('path');
    expect(sanitizeRefTitle(' [] ', A.sessionId)).toBe('0f3c2a1e');
    const long = sanitizeRefTitle('长'.repeat(200), A.sessionId);
    expect([...long]).toHaveLength(80);
    expect(long.endsWith('…')).toBe(true);
    expect(parseSessionRefLine(formatSessionRef({ ...A, title: 'x]](y)\n[z' }))).toEqual({ ...A, title: 'x(y) z' });
  });
});

describe('withSessionRefs / splitSessionRefs', () => {
  it('appends a trailing block after a blank line and splits it back', () => {
    const text = withSessionRefs([A, B], 'Compare the two');
    expect(text).toBe(`Compare the two\n\n${formatSessionRef(A)}\n${formatSessionRef(B)}`);
    expect(splitSessionRefs(text)).toEqual({ body: 'Compare the two', refs: [A, B] });
  });

  it('leaves text without references alone', () => {
    expect(withSessionRefs([], 'hello')).toBe('hello');
    expect(splitSessionRefs('hello\n\nworld')).toEqual({ body: 'hello\n\nworld', refs: [] });
  });

  it('round-trips a references-only message', () => {
    const text = withSessionRefs([A], '');
    expect(text).toBe(formatSessionRef(A));
    expect(splitSessionRefs(text)).toEqual({ body: '', refs: [A] });
  });

  it('only takes the trailing run; links inside the body stay text', () => {
    const body = `look at ${formatSessionRef(A)} first\n${formatSessionRef(B)}\nthen this`;
    expect(splitSessionRefs(body)).toEqual({ body, refs: [] });
    expect(splitSessionRefs(`${body}\n\n${formatSessionRef(A)}\n`)).toEqual({ body, refs: [A] });
  });

  it('composes with a quote: quote first, references last', () => {
    const text = quoteMessage('the agent said', withSessionRefs([A], 'agree?'));
    expect(text).toBe(`> the agent said\n\nagree?\n\n${formatSessionRef(A)}`);
    const { quote, body } = splitQuote(text);
    expect(quote).toBe('the agent said');
    expect(splitSessionRefs(body)).toEqual({ body: 'agree?', refs: [A] });
    expect(splitSessionRefs(text).body).toBe('> the agent said\n\nagree?');
  });

  it('dedupes repeated references when splitting', () => {
    const text = [formatSessionRef(A), formatSessionRef(B), formatSessionRef(A)].join('\n');
    expect(splitSessionRefs(text).refs).toEqual([A, B]);
  });
});

describe('mergeSessionRefs', () => {
  it('keeps order, drops duplicates and caps', () => {
    const many = Array.from({ length: 7 }, (_, i) => ({ sessionId: `s${i}`, title: `t${i}` }));
    expect(mergeSessionRefs([A], [B, A])).toEqual([A, B]);
    expect(mergeSessionRefs(many, [])).toHaveLength(MAX_SESSION_REFS);
  });
});

describe('findSessionRefTrigger', () => {
  it('opens on # at the start or after whitespace', () => {
    expect(findSessionRefTrigger('#', 1)).toEqual({ start: 0, end: 1, query: '' });
    expect(findSessionRefTrigger('see #quo', 8)).toEqual({ start: 4, end: 8, query: 'quo' });
    expect(findSessionRefTrigger('a\n#x', 4)).toEqual({ start: 2, end: 4, query: 'x' });
  });

  it('covers the rest of the word after the caret', () => {
    expect(findSessionRefTrigger('see #quota now', 8)).toEqual({ start: 4, end: 10, query: 'quo' });
  });

  it('stays closed for headings, mid-word #, spaces and path queries', () => {
    expect(findSessionRefTrigger('# title', 7)).toBeNull();
    expect(findSessionRefTrigger('##', 2)).toBeNull();
    expect(findSessionRefTrigger('issue#12', 8)).toBeNull();
    expect(findSessionRefTrigger('#a b', 4)).toBeNull();
    expect(findSessionRefTrigger('@`my dir #x', 11)).toBeNull();
  });
});

describe('removeSessionRefTrigger', () => {
  it('drops the query and one of the spaces around it', () => {
    const text = 'compare #quo and';
    expect(removeSessionRefTrigger(text, findSessionRefTrigger(text, 12)!)).toEqual({ text: 'compare and', caret: 8 });
    expect(removeSessionRefTrigger('#quo rest', findSessionRefTrigger('#quo rest', 4)!)).toEqual({ text: 'rest', caret: 0 });
    expect(removeSessionRefTrigger('ask #', findSessionRefTrigger('ask #', 5)!)).toEqual({ text: 'ask ', caret: 4 });
  });
});

describe('suggestion rows', () => {
  const rows = [
    session('old', 'p1', '2026-01-01T00:00:00Z', 'Old'),
    session('new', 'p1', '2026-03-01T00:00:00Z', 'New'),
    session('mine', 'p1', '2026-04-01T00:00:00Z', 'Current'),
    session('other', 'p2', '2026-05-01T00:00:00Z'),
  ];

  it('lists the project’s recent conversations, newest first, without excluded ones', () => {
    const recent = recentRefRows(rows, new Set(['mine']), 'p1');
    expect(recent.map((row) => row.ref)).toEqual([
      { sessionId: 'new', title: 'New' }, { sessionId: 'old', title: 'Old' },
    ]);
    expect(recent.every((row) => row.detail === null)).toBe(true);
  });

  it('keeps search order and names another project', () => {
    const hits = searchRefRows([rows[3], rows[0], rows[2]], new Set(['mine']), 'p1');
    expect(hits.map((row) => [row.ref.sessionId, row.ref.title, row.detail])).toEqual([
      ['other', 'other', 'p2'], ['old', 'Old', null],
    ]);
  });
});
