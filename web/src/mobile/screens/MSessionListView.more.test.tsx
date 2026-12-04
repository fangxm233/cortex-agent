import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MSessionListView, type MSessionListMore } from './MSessionListView';
import type { MSessionRow } from './m-session-list-vm';

const row = (id: string): MSessionRow => ({
  id, title: id, time: '1h', unread: false, status: { kind: 'idle', text: 'Idle' },
});

/** Every observer created, so a test can say the list's end came into view. */
let observers: Array<{ callback: IntersectionObserverCallback; disconnected: boolean }> = [];

beforeEach(() => {
  observers = [];
  vi.stubGlobal('IntersectionObserver', class {
    record: { callback: IntersectionObserverCallback; disconnected: boolean };
    constructor(callback: IntersectionObserverCallback) {
      this.record = { callback, disconnected: false };
      observers.push(this.record);
    }
    observe() {}
    disconnect() { this.record.disconnected = true; }
  });
});

afterEach(() => vi.unstubAllGlobals());

function list(count: number, more?: MSessionListMore) {
  const rows = Array.from({ length: count }, (_, i) => row(`s${i}`));
  return <MSessionListView rows={rows} more={more} presence="connected" newLabel="New" onNew={() => {}} onOpen={() => {}} />;
}

function reachEnd(): void {
  const live = observers.filter((o) => !o.disconnected).at(-1)!;
  act(() => live.callback([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver));
}

describe('mobile session list end', () => {
  it('asks for the next page when the end comes into view, and again once that page is in', () => {
    const onReachEnd = vi.fn();
    let tree!: ReactTestRenderer;
    act(() => { tree = create(list(20, { onReachEnd }), { createNodeMock: () => ({}) }); });
    reachEnd();
    expect(onReachEnd).toHaveBeenCalledTimes(1);
    act(() => tree.update(list(40, { onReachEnd })));
    expect(observers.filter((o) => !o.disconnected)).toHaveLength(1);
    reachEnd();
    expect(onReachEnd).toHaveBeenCalledTimes(2);
  });

  it('has no end marker once the whole project is loaded', () => {
    let tree!: ReactTestRenderer;
    act(() => { tree = create(list(3), { createNodeMock: () => ({}) }); });
    expect(tree.root.findAll((n) => n.props['data-session-list-end'] !== undefined)).toHaveLength(0);
    expect(observers).toHaveLength(0);
  });
});
