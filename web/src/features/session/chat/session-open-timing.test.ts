import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionTranscript } from '@cortex-agent/ui-contract';
import { openSpan, sessionOpenReport } from './session-open-timing';
import { clearTranscriptFetchLog, recordTranscriptFetch } from '@/features/session/transcript/transcript-fetch-log';
import { throttle } from '@/features/projects/session-list-refresh';

const transcript = {
  sessionId: 's1',
  turns: [{ messages: [{}, {}] }, { messages: [{}] }],
} as unknown as SessionTranscript;

afterEach(() => {
  clearTranscriptFetchLog();
  vi.useRealTimers();
});

describe('session open report', () => {
  it('times the open and the transcript request inside it', () => {
    recordTranscriptFetch('s1', 50, 900);   // before the open: not this one
    recordTranscriptFetch('s1', 120, 2900);
    const report = sessionOpenReport(openSpan('s1', false, true, 100), 3_400.4, transcript, 120.6);
    expect(report).toEqual({ sessionId: 's1', totalMs: 3300, transcriptMs: 2780, cached: false, rows: 3, longTaskMs: 121 });
  });

  it('leaves out what was not measured', () => {
    const report = sessionOpenReport(openSpan('s1', true, true, 100), 180, transcript, null);
    expect(report).toEqual({ sessionId: 's1', totalMs: 80, cached: true, rows: 3 });
  });

  it('drops spans that cannot be a measurement', () => {
    expect(sessionOpenReport(openSpan('s1', false, true, 100), 50, transcript, null)).toBeNull();
    expect(sessionOpenReport(openSpan('s1', false, true, 0), 700_000, transcript, null)).toBeNull();
  });
});

describe('throttle', () => {
  it('runs at once, then at most once per interval with one trailing run', () => {
    vi.useFakeTimers();
    const fn = vi.fn();
    const run = throttle(fn, 2_000);
    run();
    run();
    run();
    expect(fn).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(2_000);
    expect(fn).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(5_000);
    run();
    expect(fn).toHaveBeenCalledTimes(3);
    run();
    run.cancel();
    vi.advanceTimersByTime(5_000);
    expect(fn).toHaveBeenCalledTimes(3);
  });
});
