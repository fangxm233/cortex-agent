import { describe, expect, test } from 'vitest';
import {
  KEEP_HEAD, KEEP_TAIL, LINE_MAX_CHARS, WAKE_MAX_CHARS, bufferLines, fitLines, takeLines,
} from '../../../src/domain/monitors/lines.js';

const buf = (s: string) => Buffer.from(s, 'utf8');

describe('takeLines', () => {
  test('consumes through the last newline and leaves a partial line for the next read', () => {
    const r = takeLines(buf('a\nb\r\npart'), { full: false, final: false });
    expect(r.lines).toEqual(['a', 'b']);
    expect(r.consumed).toBe(Buffer.byteLength('a\nb\r\n'));
  });

  test('a final read flushes the trailing partial line', () => {
    const r = takeLines(buf('a\ntail'), { full: false, final: true });
    expect(r.lines).toEqual(['a', 'tail']);
    expect(r.consumed).toBe(6);
  });

  test('a full chunk without any newline is consumed whole so one huge line cannot stall', () => {
    const r = takeLines(buf('x'.repeat(50)), { full: true, final: false });
    expect(r.lines).toEqual(['x'.repeat(50)]);
    expect(r.consumed).toBe(50);
  });

  test('counts bytes, not characters, for multi-byte text', () => {
    const r = takeLines(buf('é漢\nz'), { full: false, final: false });
    expect(r.lines).toEqual(['é漢']);
    expect(r.consumed).toBe(Buffer.byteLength('é漢\n'));
  });

  test('empty chunk yields nothing', () => {
    expect(takeLines(Buffer.alloc(0), { full: false, final: true })).toEqual({ lines: [], consumed: 0 });
  });
});

describe('bufferLines', () => {
  test('keeps everything while under the bound', () => {
    expect(bufferLines(['a'], 0, ['b', 'c'])).toEqual({ pending: ['a', 'b', 'c'], omitted: 0 });
  });

  test('keeps the first and last lines and counts the dropped middle', () => {
    const lines = Array.from({ length: 100 }, (_, i) => `l${i}`);
    const r = bufferLines([], 0, lines);
    expect(r.pending).toHaveLength(KEEP_HEAD + KEEP_TAIL);
    expect(r.pending.slice(0, KEEP_HEAD)).toEqual(['l0', 'l1', 'l2', 'l3', 'l4']);
    expect(r.pending.at(-1)).toBe('l99');
    expect(r.omitted).toBe(100 - KEEP_HEAD - KEEP_TAIL);
  });

  test('accumulates omitted across calls and keeps the original head', () => {
    const first = bufferLines([], 0, Array.from({ length: 40 }, (_, i) => `a${i}`));
    const second = bufferLines(first.pending, first.omitted, ['b0', 'b1']);
    expect(second.pending[0]).toBe('a0');
    expect(second.pending.at(-1)).toBe('b1');
    expect(second.omitted).toBe(first.omitted + 2);
  });
});

describe('fitLines', () => {
  test('clips long lines', () => {
    const r = fitLines(['y'.repeat(LINE_MAX_CHARS + 50)], 0);
    expect(r.shown[0].length).toBeLessThanOrEqual(LINE_MAX_CHARS + 1);
    expect(r.shown[0].endsWith('…')).toBe(true);
  });

  test('drops lines after the head until the wake fits its char budget', () => {
    const lines = Array.from({ length: 30 }, (_, i) => `${i}`.padEnd(LINE_MAX_CHARS, '.'));
    const r = fitLines(lines, 3);
    const total = r.shown.reduce((n, l) => n + l.length + 1, 0);
    expect(total).toBeLessThanOrEqual(WAKE_MAX_CHARS);
    expect(r.shown[0].startsWith('0')).toBe(true);
    expect(r.shown.at(-1)!.startsWith('29')).toBe(true);
    expect(r.omitted).toBe(3 + 30 - r.shown.length);
  });
});
