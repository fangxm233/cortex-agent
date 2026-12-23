// Loading and failure are not "empty": the list screens keep their header, say what is happening,
// and give a failed load a Retry.
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import { en } from '@/i18n';
import { mLoadStatus, type MLoadStatus } from '@/mobile/ui/kit';
import { MSessionListView } from './MSessionListView';
import { MMemoryView } from './MMemoryView';
import { MIssuesView } from './MIssuesView';
import type { MMemoryVm } from './m-memory-vm';


function text(node: ReactTestInstance): string {
  return node.children.map((child) => (typeof child === 'string' ? child : text(child))).join('');
}

function loadState(tree: ReactTestRenderer): string | null {
  const hit = tree.root.findAll((n) => typeof n.type === 'string' && n.props['data-m-load-state'] !== undefined);
  return hit[0]?.props['data-m-load-state'] ?? null;
}

function render(element: JSX.Element): ReactTestRenderer {
  let tree!: ReactTestRenderer;
  act(() => { tree = create(element, { createNodeMock: () => ({}) }); });
  return tree;
}

describe('mLoadStatus', () => {
  it('tells a first load and a failed one apart from an empty answer', () => {
    expect(mLoadStatus({ isLoading: true, isError: false, data: undefined })).toBe('loading');
    expect(mLoadStatus({ isLoading: false, isError: true, data: undefined })).toBe('error');
    expect(mLoadStatus({ isLoading: false, isError: false, data: [] })).toBe('ready');
  });

  it('keeps showing data it already has when a refetch fails', () => {
    expect(mLoadStatus({ isLoading: false, isError: true, data: [] })).toBe('ready');
  });

  it('treats a query that is not enabled yet as empty, not loading forever', () => {
    expect(mLoadStatus({ isLoading: false, isError: false, data: undefined })).toBe('ready');
  });
});

describe('session list load states', () => {
  const list = (status: MLoadStatus, onRetry = vi.fn()) => (
    <MSessionListView rows={[]} load={{ status, onRetry }} presence="connected" newLabel="New" onNew={() => {}} onOpen={() => {}} />
  );

  it('keeps the header and says loading, not "no sessions"', () => {
    const tree = render(list('loading'));
    const all = text(tree.root);
    expect(loadState(tree)).toBe('loading');
    expect(all).toContain(en.sessions);
    expect(all).toContain(en.cmLoading);
    expect(all).not.toContain(en.slEmpty);
  });

  it('offers Retry when the list failed to load', () => {
    const onRetry = vi.fn();
    const tree = render(list('error', onRetry));
    expect(loadState(tree)).toBe('error');
    expect(text(tree.root)).not.toContain(en.slEmpty);
    const retry = tree.root.find((n) => n.type === 'button' && text(n) === en.cmRetry);
    act(() => retry.props.onClick());
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('still says empty once an empty list has arrived', () => {
    const tree = render(list('ready'));
    expect(loadState(tree)).toBeNull();
    expect(text(tree.root)).toContain(en.slEmpty);
  });
});

describe('memory and issues load states', () => {
  const vm = { isEmpty: true, core: [], dirs: [], fileCount: 0 } as unknown as MMemoryVm;

  it('memory keeps its drill header while the tree loads, and offers Retry on failure', () => {
    const loading = render(<MMemoryView vm={vm} openDirs={new Set()} onToggleDir={() => {}} onBack={() => {}} onOpenFile={() => {}}
      load={{ status: 'loading', onRetry: () => {} }} />);
    expect(text(loading.root)).toContain(en.projectMemory);
    expect(text(loading.root)).not.toContain(en.memEmpty);
    expect(loadState(loading)).toBe('loading');
    const failed = render(<MMemoryView vm={vm} openDirs={new Set()} onToggleDir={() => {}} onBack={() => {}} onOpenFile={() => {}}
      load={{ status: 'error', onRetry: () => {} }} />);
    expect(loadState(failed)).toBe('error');
  });

  it('issues says failed, not "no issues", when the list did not arrive', () => {
    const tree = render(<MIssuesView cards={[]} expandedId={null} busy={false} onBack={() => {}} onExpand={() => {}}
      onDelete={() => {}} onHandle={() => {}} load={{ status: 'error', onRetry: () => {} }} />);
    expect(loadState(tree)).toBe('error');
    expect(text(tree.root)).toContain(en.issuesTitle);
    expect(text(tree.root)).not.toContain(en.isEmptyTitle);
  });
});
