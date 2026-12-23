import { act, create } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import type { TranscriptInteractionDetail } from '@cortex-agent/ui-contract';
import { LangProvider } from '@/i18n';
import type { InteractionActions } from '@/features/session/interaction/useInteractionActions';
import type { ChatRow } from '@/features/session/transcript/transcript-vm';

vi.mock('react-router-dom', () => ({
  useNavigate: () => vi.fn(),
  useLocation: () => ({ pathname: '/m/session/s1', state: null }),
}));

import { useMobileInteractions, type MobileInteractionRouting } from './m-chat-interactions';

const plan: ChatRow = {
  kind: 'interaction',
  subtype: 'plan-approval',
  text: 'plan',
  detail: {
    id: 'p1', kind: 'plan-approval', status: 'pending',
    payload: { planContent: '# Plan\n\nstep', planFilePath: 'plans/p.md' },
  } as TranscriptInteractionDetail,
};

function actions(rejectPlan: InteractionActions['rejectPlan']): InteractionActions {
  return {
    answerQuestion: vi.fn(async () => true), approvePlan: vi.fn(async () => true), rejectPlan,
    cancelResume: vi.fn(), resumeCancelled: false, busy: false,
  };
}

function mount(ix: InteractionActions, setText: (next: unknown) => void) {
  const out: { routing: MobileInteractionRouting | null } = { routing: null };
  function Probe() {
    out.routing = useMobileInteractions({ rows: [plan], sessionId: 's1', actions: ix, editing: false, setText: setText as never });
    return null;
  }
  act(() => { create(<LangProvider><Probe /></LangProvider>); });
  return out;
}

describe('mobile plan rejection through the composer', () => {
  it('keeps the typed reason and the reject mode when sending fails, and clears both once it works', async () => {
    let result = false;
    const rejectPlan = vi.fn(async () => result);
    const setText = vi.fn();
    const view = mount(actions(rejectPlan), setText);
    act(() => view.routing!.interactions.onRejectStart({ requestId: 'p1' } as never));
    expect(view.routing!.rejectArmed).toBe(true);

    await act(async () => { view.routing!.submit('too broad'); });
    expect(rejectPlan).toHaveBeenCalledWith('p1', 'too broad');
    expect(setText).not.toHaveBeenCalled();
    expect(view.routing!.rejectArmed).toBe(true);

    result = true;
    await act(async () => { view.routing!.submit('too broad'); });
    expect(setText).toHaveBeenCalledTimes(1);
    const clear = setText.mock.calls[0][0] as (current: string) => string;
    expect(clear('too broad')).toBe('');
    expect(clear('something newer')).toBe('something newer');
    expect(view.routing!.rejectArmed).toBe(false);
  });
});
