import { act, create } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  mutateAsync: vi.fn(),
  toast: vi.fn(),
  invalidate: vi.fn(),
}));

vi.mock('@tanstack/react-query', () => ({
  useMutation: () => ({ isPending: false, mutate: vi.fn(), mutateAsync: h.mutateAsync }),
  useQueryClient: () => ({ invalidateQueries: h.invalidate }),
}));
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    sessions: {
      answerQuestion: { mutationOptions: () => ({}) },
      respondPlan: { mutationOptions: () => ({}) },
      cancelResume: { mutationOptions: () => ({}) },
      transcript: { queryFilter: () => ({}) },
      pendingInteraction: { queryFilter: () => ({}) },
    },
  }),
}));
vi.mock('@/design/Toast', () => ({ useToastOptional: () => ({ toast: h.toast }) }));
vi.mock('@/i18n', () => ({ useVocab: () => new Proxy({}, { get: (_t, key) => String(key) }) }));

import { useInteractionActions, type InteractionActions } from './useInteractionActions';

function mount(): InteractionActions {
  let actions!: InteractionActions;
  function Probe() { actions = useInteractionActions('s1'); return null; }
  act(() => { create(<Probe />); });
  return actions;
}

beforeEach(() => {
  h.mutateAsync.mockReset();
  h.toast.mockReset();
  h.invalidate.mockReset();
});

describe('useInteractionActions', () => {
  it('reports a failed answer with the server reason and resolves false', async () => {
    h.mutateAsync.mockRejectedValue(new Error('session is gone'));
    const actions = mount();
    await expect(actions.answerQuestion('r1', { Which: 'A' })).resolves.toBe(false);
    expect(h.toast).toHaveBeenCalledWith({ title: 'ixAnswerFailed', description: 'session is gone', tone: 'failed' });
    expect(h.invalidate).toHaveBeenCalled();
  });

  it('resolves true and stays quiet when the plan rejection goes through', async () => {
    h.mutateAsync.mockResolvedValue({ ok: true });
    const actions = mount();
    await expect(actions.rejectPlan('r1', 'narrow it')).resolves.toBe(true);
    expect(h.mutateAsync).toHaveBeenCalledWith({ requestId: 'r1', approved: false, feedback: 'narrow it' });
    expect(h.toast).not.toHaveBeenCalled();
  });
});
