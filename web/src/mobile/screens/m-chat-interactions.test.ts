import { describe, expect, it } from 'vitest';
import type { TranscriptInteractionDetail } from '@cortex-agent/ui-contract';
import type { ChatRow } from '@/features/session/transcript/transcript-vm';
import { pendingInteractionOf } from './m-chat-interactions';

const ask = (id: string, blocking?: boolean): ChatRow => ({
  kind: 'interaction',
  subtype: 'ask-user',
  text: 'q',
  detail: {
    id, kind: 'ask-user', status: 'pending',
    payload: { questions: [{ question: 'Which?', options: [{ label: 'A' }] }], ...(blocking === false ? { blocking } : {}) },
  } as TranscriptInteractionDetail,
});

describe('pendingInteractionOf', () => {
  it('lets a blocking ask own the composer', () => {
    expect(pendingInteractionOf([ask('b1')])?.detail.id).toBe('b1');
  });

  it('leaves a non-blocking ask off the composer until Custom… arms it', () => {
    const rows = [ask('n1', false)];
    expect(pendingInteractionOf(rows)).toBeNull();
    expect(pendingInteractionOf(rows, 'other')).toBeNull();
    expect(pendingInteractionOf(rows, 'n1')?.detail.id).toBe('n1');
  });
});
