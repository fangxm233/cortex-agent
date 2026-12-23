import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { en } from '@/i18n';
import { DeskAskCard, DeskPlanCard } from './InteractionCards';
import { PlanReadOverlay } from './PlanReadOverlay';
import { emptyDeskAsk, type AskCardModel, type PlanCardModel } from './interaction-vm';

vi.mock('./useInteractionTtl', () => ({ useTtlSeconds: () => 60 }));
vi.mock('@/design/ChatMarkdown', () => ({ ChatMarkdown: ({ text }: { text: string }) => <div>{text}</div> }));
const modal = vi.hoisted(() => ({ props: null as any }));
vi.mock('@/design/Modal', () => ({
  Modal: (props: any) => {
    modal.props = props;
    return <div role="dialog" aria-label={props.title} style={props.contentStyle}>{props.children}</div>;
  },
}));

const copy = en;
const ask: AskCardModel = {
  requestId: 'ask-1', shortId: 'ask-1', status: 'pending', level: null, blocking: true, ts: null, timeLabel: null,
  questions: [{ question: 'Choose storage', multiSelect: false, answer: null,
    options: [{ label: 'SQLite', description: 'Local database' }] }],
};
const plan: PlanCardModel = {
  requestId: 'plan-1', status: 'pending', title: 'Storage plan', filePath: '/plan.md',
  lineCount: 2, planContent: '# Storage\nUse SQLite', feedback: null, ts: null, timeLabel: null,
};
const trees: ReactTestRenderer[] = [];
function mount(node: React.ReactElement): ReactTestRenderer {
  let tree!: ReactTestRenderer;
  act(() => { tree = create(node); });
  trees.push(tree);
  return tree;
}
afterEach(() => {
  act(() => trees.splice(0).forEach((tree) => tree.unmount()));
  vi.unstubAllGlobals();
});

describe('interaction presentation', () => {
  it('uses native pressed choices and a disabled unanswered submit', () => {
    const onState = vi.fn();
    const tree = mount(<DeskAskCard model={ask} state={emptyDeskAsk} copy={copy}
      onState={onState} onSubmit={vi.fn()} busy={false} />);
    const [option, , submit] = tree.root.findAllByType('button');
    expect(option.props.style.background).toBe('var(--material-control-bg)');
    expect(option.props.style.backdropFilter).toBeUndefined();
    expect(option.props['aria-pressed']).toBe(false);
    expect(option.props.className).toContain('focus-visible:outline');
    expect(submit.props.disabled).toBe(true);
    act(() => option.props.onClick());
    expect(onState.mock.calls[0][0].picks).toEqual({ 0: ['SQLite'] });
  });

  it('shows the TTL countdown only on a blocking question', () => {
    const text = (model: AskCardModel) => JSON.stringify(mount(<DeskAskCard model={model} state={emptyDeskAsk}
      copy={copy} onState={vi.fn()} onSubmit={vi.fn()} busy={false} />).toJSON());
    expect(text(ask)).toContain(copy.ixTtlPrefix);
    const nonBlocking = text({ ...ask, blocking: false, timeLabel: '07:38' });
    expect(nonBlocking).not.toContain(copy.ixTtlPrefix);
    expect(nonBlocking).toContain('07:38');
  });

  it('keeps resolved questions readable without fading the card', () => {
    const tree = mount(<DeskAskCard model={{ ...ask, status: 'answered' }} state={emptyDeskAsk}
      copy={copy} onState={vi.fn()} onSubmit={vi.fn()} busy={false} />);
    const card = tree.root.findAllByType('div')[0];
    expect(card.props.style.background).toBe('var(--material-card-bg)');
    expect(card.props.style.boxShadow).toBe('var(--material-card-shadow)');
    expect(card.props.style.backdropFilter).toBeUndefined();
    expect(card.props.style.opacity).toBeUndefined();
    expect(tree.root.findAllByType('button')).toHaveLength(0);
  });

  it('keeps feedback input stable and requires text before returning a plan', () => {
    const onReject = vi.fn();
    const tree = mount(<DeskPlanCard model={plan} copy={copy} feedbackOpen
      onFeedbackOpen={vi.fn()} onApprove={vi.fn()} onReject={onReject} onOpenRead={vi.fn()} busy={false} />);
    const input = tree.root.findByType('textarea');
    expect(input.props.style.background).toBe('var(--material-inset-bg)');
    const confirm = tree.root.findAllByType('button').at(-1)!;
    expect(confirm.props.disabled).toBe(true);
    act(() => input.props.onChange({ target: { value: ' Keep the logs ' } }));
    act(() => confirm.props.onClick());
    expect(onReject).toHaveBeenCalledWith('Keep the logs');
  });

  it('keeps reading available but disables a busy plan approval', () => {
    const onOpenRead = vi.fn();
    const tree = mount(<DeskPlanCard model={plan} copy={copy} feedbackOpen={false}
      onFeedbackOpen={vi.fn()} onApprove={vi.fn()} onReject={vi.fn()} onOpenRead={onOpenRead} busy />);
    const [read, , approve] = tree.root.findAllByType('button');
    act(() => read.props.onClick());
    expect(onOpenRead).toHaveBeenCalledOnce();
    expect(approve.props.disabled).toBe(true);
  });

  it('retains custom plan overlay Escape and callback behavior', () => {
    const addEventListener = vi.fn();
    vi.stubGlobal('window', { addEventListener, removeEventListener: vi.fn() });
    const onClose = vi.fn();
    const onApprove = vi.fn();
    const tree = mount(<PlanReadOverlay model={plan} copy={copy} onClose={onClose}
      onApprove={onApprove} onRequestChanges={vi.fn()} />);
    expect(tree.root.findByProps({ role: 'dialog' }).props.style.backdropFilter).toBe('var(--glass-filter)');
    const composing = { key: 'Escape', isComposing: true, preventDefault: vi.fn() };
    modal.props.onEscapeKeyDown(composing);
    expect(composing.preventDefault).toHaveBeenCalled();
    act(() => modal.props.onOpenChange(false));
    expect(onClose).toHaveBeenCalledOnce();
    const progressBars = tree.root.findAll((node) => node.type === 'div' && node.props.style?.height === 3);
    expect(progressBars).toHaveLength(1);
    expect(progressBars[0].findAllByType('div').find((node) => node.props.style?.width !== undefined)?.props.style.width).toBe('0%');
    const approve = tree.root.findAllByType('button')[2];
    act(() => approve.props.onClick());
    expect(onApprove).toHaveBeenCalledOnce();
  });

  it('keeps sealed overlay status readable without a progress bar or action button', () => {
    vi.stubGlobal('window', { addEventListener: vi.fn(), removeEventListener: vi.fn() });
    const tree = mount(<PlanReadOverlay model={{ ...plan, status: 'approved' }} copy={copy}
      onClose={vi.fn()} onApprove={vi.fn()} onRequestChanges={vi.fn()} />);
    expect(tree.root.findAll((node) => node.type === 'div' && node.props.style?.height === 3)).toHaveLength(0);
    expect(tree.root.findAllByType('button')).toHaveLength(1);
    expect(JSON.stringify(tree.toJSON())).toContain('approved');
  });
});
