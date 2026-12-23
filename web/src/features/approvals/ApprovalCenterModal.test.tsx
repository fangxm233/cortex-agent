import { act, create } from 'react-test-renderer';
import type { ApprovalInfo } from '@cortex-agent/ui-contract';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApprovalQueue } from './useApprovalQueue';

const adapter = vi.hoisted(() => ({
  approve: vi.fn<(id: string) => Promise<void>>(),
  reject: vi.fn<(id: string, feedback?: string) => Promise<void>>(),
  toast: vi.fn(),
  modalProps: null as any,
}));

function approval(id: string): ApprovalInfo {
  return {
    id,
    title: `Approval ${id}`,
    projectId: null,
    operation: 'dispatch',
    reason: 'reason',
    impact: 'impact',
    command: null,
    status: 'pending',
    queuedAt: null,
    decidedAt: null,
    feedback: null,
    provenance: null,
    taskRef: null,
  };
}

const queue: ApprovalQueue = {
  entries: [approval('apr-1'), approval('apr-2')],
  approve: adapter.approve,
  reject: adapter.reject,
  isPending: false,
  loading: false,
  error: null,
  retry: vi.fn(),
};

vi.mock('./useApprovalQueue', () => ({ useApprovalQueue: () => queue }));
vi.mock('@/design', async (original) => ({ ...await original<object>(), useToast: () => ({ toast: adapter.toast }) }));
vi.mock('@/design/Modal', async (original) => ({
  ...await original<object>(),
  Modal: (props: any) => {
    adapter.modalProps = props;
    return <div {...props.contentDataAttributes}>{props.children}</div>;
  },
}));
vi.mock('@/i18n', () => ({
  useVocab: () => new Proxy({}, { get: (_target, key) => String(key) }),
  useLang: () => 'en',
}));

import { ApprovalCenterModal } from './ApprovalCenterModal';

beforeEach(() => {
  adapter.approve.mockReset().mockResolvedValue();
  adapter.reject.mockReset().mockResolvedValue();
  adapter.toast.mockReset();
  adapter.modalProps = null;
  queue.entries = [approval('apr-1'), approval('apr-2')];
  queue.loading = false;
  queue.error = null;
  vi.stubGlobal('window', { addEventListener: vi.fn(), removeEventListener: vi.fn() });
});

describe('ApprovalCenterModal', () => {
  it('keeps approval selection keyboard reachable with one boundary', () => {
    let renderer!: ReturnType<typeof create>;
    act(() => { renderer = create(<ApprovalCenterModal open onClose={vi.fn()} />); });
    const selected = renderer.root.findByProps({ 'data-approval-id': 'apr-1' });
    expect(selected.props.tabIndex).toBe(0);
    expect(selected.props['aria-pressed']).toBe(true);
    // A plain row: the selection is the gray tint, with no card border, shadow or blur.
    expect(selected.props.style.background).toBe('var(--proto-gray)');
    expect(selected.props.style.boxShadow).toBeUndefined();
    expect(selected.props.style.border).toBeUndefined();
    expect(selected.props.style.backdropFilter).toBeUndefined();
    const other = renderer.root.findByProps({ 'data-approval-id': 'apr-2' });
    expect(other.props.style.background).toBeUndefined();
    const click = vi.fn();
    const preventDefault = vi.fn();
    act(() => selected.props.onKeyDown({ key: ' ', preventDefault, currentTarget: { click } }));
    expect(click).toHaveBeenCalledOnce();
    expect(preventDefault).toHaveBeenCalledOnce();
    const close = renderer.root.findByProps({ 'aria-label': 'cmClose' });
    expect(close.type).toBe('button');
    // Status is a dot and its word, not a filled badge.
    const status = renderer.root.findByProps({ 'data-approval-status': '' });
    expect(status.props.style.background).toBeUndefined();
    expect(status.findAllByProps({ 'aria-hidden': 'true' })[0].props.style.background).toBe('var(--proto-amber)');
    act(() => renderer.unmount());
  });

  it('keeps deny feedback and toast in the desktop surface while handing decisions to the queue', async () => {
    let renderer: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(<ApprovalCenterModal open onClose={vi.fn()} />);
    });

    act(() => renderer!.root.findByProps({ 'data-action': 'arm' }).props.onClick());
    const field = renderer!.root.findByProps({ 'data-approval-feedback': '' });
    act(() => field.props.onChange({ target: { value: '  explain first  ' } }));

    await act(async () => {
      renderer!.root.findByProps({ 'data-action': 'reject' }).props.onClick();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(adapter.reject).toHaveBeenCalledWith('apr-1', '  explain first  ');
    expect(renderer!.root.findAllByProps({ 'data-approval-feedback': '' })).toHaveLength(0);
  });

  it('keeps the typed reason and says why when the rejection fails', async () => {
    adapter.reject.mockRejectedValue(new Error('gate offline'));
    let renderer!: ReturnType<typeof create>;
    act(() => { renderer = create(<ApprovalCenterModal open onClose={vi.fn()} />); });
    act(() => renderer.root.findByProps({ 'data-action': 'arm' }).props.onClick());
    act(() => renderer.root.findByProps({ 'data-approval-feedback': '' }).props.onChange({ target: { value: 'too broad' } }));
    await act(async () => {
      renderer.root.findByProps({ 'data-action': 'reject' }).props.onClick();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(adapter.toast).toHaveBeenCalledWith({ title: 'apToastRejectFailed', description: 'gate offline', tone: 'failed' });
    expect(renderer.root.findByProps({ 'data-approval-feedback': '' }).props.value).toBe('too broad');
    act(() => renderer.unmount());
  });

  it('keeps a typed reason across switching cards and closing', () => {
    let renderer!: ReturnType<typeof create>;
    act(() => { renderer = create(<ApprovalCenterModal open onClose={vi.fn()} />); });
    act(() => renderer.root.findByProps({ 'data-action': 'arm' }).props.onClick());
    act(() => renderer.root.findByProps({ 'data-approval-feedback': '' }).props.onChange({ target: { value: 'draft' } }));
    act(() => renderer.update(<ApprovalCenterModal open={false} onClose={vi.fn()} />));
    act(() => renderer.update(<ApprovalCenterModal open onClose={vi.fn()} />));
    expect(renderer.root.findByProps({ 'data-approval-feedback': '' }).props.value).toBe('draft');
    act(() => renderer.unmount());
  });

  it('ignores the Escape that closes an input method candidate list', () => {
    act(() => { create(<ApprovalCenterModal open onClose={vi.fn()} />); });
    const preventDefault = vi.fn();
    adapter.modalProps.onEscapeKeyDown({ key: 'Escape', isComposing: true, preventDefault });
    expect(preventDefault).toHaveBeenCalled();
  });

  it('says it is loading, or that loading failed with a retry, instead of all clear', () => {
    queue.entries = [];
    queue.loading = true;
    let renderer!: ReturnType<typeof create>;
    act(() => { renderer = create(<ApprovalCenterModal open onClose={vi.fn()} />); });
    expect(renderer.root.findAllByProps({ 'data-approval-loading': '' })).toHaveLength(1);
    queue.loading = false;
    queue.error = new Error('down');
    act(() => renderer.update(<ApprovalCenterModal open onClose={vi.fn()} />));
    act(() => renderer.root.findByProps({ 'data-action': 'retry-load' }).props.onClick());
    expect(queue.retry).toHaveBeenCalled();
    act(() => renderer.unmount());
  });
});
