import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { SessionInfo } from '@cortex-agent/ui-contract';

const search = vi.hoisted(() => vi.fn());
const projectSessions = vi.hoisted(() => ({ rows: [] as SessionInfo[] }));

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    sessions: {
      search: { queryOptions: (input: object) => ({ queryKey: ['sessions.search', input], queryFn: () => search(input) }) },
    },
  }),
}));
vi.mock('@/features/projects/useProjectSessions', () => ({
  useProjectSessions: () => ({ data: projectSessions.rows }),
}));

import { useSessionRefCompletion, REF_SEARCH_DEBOUNCE_MS, type SessionRefCompletion } from './useSessionRefCompletion';
import type { SessionRef } from './session-ref';

function session(sessionId: string, label: string, lastUsedAt: string, projectId = 'p1'): SessionInfo {
  return { sessionId, label, projectId, lastUsedAt, createdAt: lastUsedAt } as SessionInfo;
}

interface Harness {
  completion: SessionRefCompletion;
  text: string;
  refs: SessionRef[];
  type: (text: string, caret?: number) => void;
}

function Probe({ out, initialRefs }: { out: { current: Harness | null }; initialRefs: SessionRef[] }): null {
  const [text, setText] = useState('');
  const [refs, setRefs] = useState(initialRefs);
  const completion = useSessionRefCompletion({
    text, setText, sessionId: 'current', projectId: 'p1', refs,
    onPick: (ref) => setRefs((prev) => [...prev, ref]),
  });
  out.current = {
    completion, text, refs,
    type: (value, caret = value.length) => { setText(value); completion.track(value, caret); },
  };
  return null;
}

let renderer: ReactTestRenderer;
let client: QueryClient;

function mount(initialRefs: SessionRef[] = []): { current: Harness | null } {
  const out: { current: Harness | null } = { current: null };
  act(() => {
    renderer = create(<QueryClientProvider client={client}><Probe out={out} initialRefs={initialRefs} /></QueryClientProvider>);
  });
  return out;
}

function key(out: { current: Harness | null }, name: string): boolean {
  let taken = false;
  act(() => { taken = out.current!.completion.onKey({ key: name, preventDefault: () => {} }); });
  return taken;
}

beforeEach(() => {
  vi.useFakeTimers();
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  projectSessions.rows = [
    session('current', 'This one', '2026-05-01T00:00:00Z'),
    session('s-old', 'Older plan', '2026-01-01T00:00:00Z'),
    session('s-new', 'Newer plan', '2026-03-01T00:00:00Z'),
  ];
  search.mockImplementation(async () => [session('s-hit', 'Quota gate', '2026-02-01T00:00:00Z', 'p2'), session('current', 'This one', '2026-05-01T00:00:00Z')]);
});
afterEach(() => {
  act(() => renderer?.unmount());
  vi.useRealTimers();
  search.mockReset();
});

describe('useSessionRefCompletion', () => {
  it('an empty # lists recent conversations of the project without asking the server', () => {
    const out = mount();
    act(() => out.current!.type('compare #'));
    const { completion } = out.current!;
    expect(completion.open).toBe(true);
    expect(completion.suggestions.map((row) => row.ref.sessionId)).toEqual(['s-new', 's-old']);
    expect(search).not.toHaveBeenCalled();
  });

  it('↓ then ⏎ picks: the #query leaves the text and the conversation joins the references', () => {
    const out = mount();
    act(() => out.current!.type('compare # and'.slice(0, 9)));
    expect(key(out, 'ArrowDown')).toBe(true);
    expect(key(out, 'Enter')).toBe(true);
    expect(out.current!.text).toBe('compare ');
    expect(out.current!.refs).toEqual([{ sessionId: 's-old', title: 'Older plan' }]);
    expect(out.current!.completion.open).toBe(false);
  });

  it('Tab picks too, and a picked conversation is not offered again', () => {
    const out = mount();
    act(() => out.current!.type('#'));
    expect(key(out, 'Tab')).toBe(true);
    expect(out.current!.refs.map((ref) => ref.sessionId)).toEqual(['s-new']);
    act(() => out.current!.type('#'));
    expect(out.current!.completion.suggestions.map((row) => row.ref.sessionId)).toEqual(['s-old']);
  });

  it('a word searches the server after the debounce, without the open conversation', async () => {
    const out = mount();
    act(() => out.current!.type('#quo'));
    expect(out.current!.completion.loading).toBe(true);
    expect(search).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(REF_SEARCH_DEBOUNCE_MS + 10); });
    expect(search).toHaveBeenCalledWith({ query: 'quo', limit: 20 });
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    const rows = out.current!.completion.suggestions;
    expect(rows.map((row) => [row.ref.sessionId, row.detail])).toEqual([['s-hit', 'p2']]);
    expect(out.current!.completion.loading).toBe(false);
  });

  it('Esc closes and keeps the text until that # is gone', () => {
    const out = mount();
    act(() => out.current!.type('see #'));
    expect(key(out, 'Escape')).toBe(true);
    expect(out.current!.completion.open).toBe(false);
    expect(out.current!.text).toBe('see #');
    act(() => out.current!.type('see #x'));
    expect(out.current!.completion.open).toBe(false);
    act(() => out.current!.type('see '));
    act(() => out.current!.type('see #'));
    expect(out.current!.completion.open).toBe(true);
  });

  it('lets keys through when closed or when the message holds five references', () => {
    const out = mount(Array.from({ length: 5 }, (_, i) => ({ sessionId: `r${i}`, title: `r${i}` })));
    expect(key(out, 'Enter')).toBe(false);
    act(() => out.current!.type('#'));
    expect(out.current!.completion.full).toBe(true);
    expect(out.current!.completion.suggestions).toEqual([]);
    expect(key(out, 'Enter')).toBe(false);
  });
});
