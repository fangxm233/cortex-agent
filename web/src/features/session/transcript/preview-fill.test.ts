import { describe, expect, it } from 'vitest';
import type { SessionTranscript, TranscriptMessage } from '@cortex-agent/ui-contract';
import { buildTranscriptRows, fillPreviews, previewSlot, type BuildOpts } from './transcript-vm';

const ts = '2026-07-07T07:42:00.000Z';
const now = new Date('2026-07-07T09:00:00.000Z');
const message = (type: TranscriptMessage['type'], text: string, input: string | null = null): TranscriptMessage => ({
  type, text, ts, elapsedMs: null, toolName: type === 'tool' ? text : null, toolInput: input,
});
const transcript = (messages: TranscriptMessage[]): SessionTranscript => ({ sessionId: 's', turns: [{ turnIndex: 0, messages }] });

/** What a surface renders: built once with slots, then filled with the texts of this delta. */
function slotted(t: SessionTranscript, opts: BuildOpts): ReturnType<typeof buildTranscriptRows> {
  const base = buildTranscriptRows(t, [], { ...opts, streamingText: previewSlot(opts.streamingText), thinkingText: previewSlot(opts.thinkingText) });
  return fillPreviews(base, opts.streamingText, opts.thinkingText);
}

describe('rows built with preview slots, then filled', () => {
  const afterTools = transcript([message('user', 'go'), message('tool', 'Bash', 'pwd')]);
  const afterText = transcript([message('user', 'go'), message('assistant', 'looking')]);
  const pendingUser = [{ text: 'next', ts }];

  it.each<[string, SessionTranscript, BuildOpts]>([
    ['an answer being written', afterText, { running: true, streaming: true, streamingText: 'the answer so far' }],
    ['a thought on its own row', afterText, { running: true, thinkingText: 'weigh it' }],
    ['a thought joining the tool run before it', afterTools, { running: true, thinkingText: 'check the output' }],
    ['a thought and an answer, with unread input below', afterTools,
      { running: true, streaming: true, thinkingText: 'hmm', streamingText: 'so', pendingUser }],
    ['no preview at all', afterTools, { running: true, pendingUser }],
  ])('match a build with the texts for %s', (_, t, opts) => {
    expect(slotted(t, { ...opts, now })).toEqual(buildTranscriptRows(t, [], { ...opts, now }));
  });

  it('keep every row but the previews, so a delta re-renders nothing else', () => {
    const base = buildTranscriptRows(afterTools, [], { running: true, now, thinkingText: previewSlot('a'), streamingText: previewSlot('b') });
    const filled = fillPreviews(base, 'a', 'b');
    const changed = filled.map((row, i) => row !== base[i]);
    expect(changed).toEqual(base.map((row) => row.kind === 'assistant' || row.kind === 'tools'));
  });

  it('return the build itself when nothing is being written', () => {
    const base = buildTranscriptRows(afterTools, [], { running: true, now });
    expect(fillPreviews(base, null, null)).toBe(base);
  });
});
