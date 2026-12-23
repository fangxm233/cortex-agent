import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatMarkdown } from '@/design/ChatMarkdown';
import { ChatMediaProvider } from './ChatMediaProvider';

const mocks = vi.hoisted(() => ({
  resolve: vi.fn(), open: vi.fn(), near: true, downloadFailed: false,
}));
vi.mock('@/lib/trpc', () => {
  const client = { sessions: { resolveMedia: { mutate: mocks.resolve } } };
  return { useTRPCClient: () => client };
});
vi.mock('./MediaViewer', () => ({ useMediaViewer: () => ({ openMedia: mocks.open }) }));
// A stateful stand-in for the IntersectionObserver hook: a change re-renders the media itself, as the
// real hook does — the memoized markdown around it does not re-render for it.
const nearListeners = vi.hoisted(() => new Set<() => void>());
vi.mock('./useNearViewport', async () => {
  const { useSyncExternalStore } = await import('react');
  const subscribe = (fn: () => void) => { nearListeners.add(fn); return () => { nearListeners.delete(fn); }; };
  return { useNearViewport: () => useSyncExternalStore(subscribe, () => mocks.near) };
});
function setNear(near: boolean): void {
  mocks.near = near;
  nearListeners.forEach((fn) => fn());
}
vi.mock('./useWorkspaceObjectUrl', () => ({
  useWorkspaceObjectUrlState: (path?: string) => ({ url: path && !mocks.downloadFailed ? 'blob:preview' : null, failed: mocks.downloadFailed }),
}));

let renderer: ReactTestRenderer;
function Message({ src, ts = '2026-10-15T12:00:00Z', text }: { src: string; ts?: string; text?: string }): JSX.Element {
  return <ChatMediaProvider sessionId="s1" ts={ts || undefined}><ChatMarkdown text={text ?? `before ![plot](${src}) after`} /></ChatMediaProvider>;
}
/** Ref'd host nodes, positioned in the document in the order they are created. */
function documentNodes(): { createNodeMock: () => unknown } {
  let made = 0;
  return {
    createNodeMock: () => {
      const order = made++;
      return { order, compareDocumentPosition: (other: { order: number }) => (other.order > order ? 4 : 2) };
    },
  };
}
async function render(src: string, ts?: string, text?: string): Promise<void> {
  await act(async () => { renderer = create(<Message src={src} ts={ts} text={text} />, documentNodes()); });
}
beforeEach(() => {
  mocks.near = true;
  mocks.downloadFailed = false;
  mocks.resolve.mockReset().mockResolvedValue({ path: 'workspace/outputs/s1/inline/a.png', name: 'a.png', kind: 'image' });
  mocks.open.mockReset();
});
afterEach(() => { act(() => renderer?.unmount()); });

describe('assistant inline media', () => {
  it('keeps image alt text inert without a chat context', () => {
    act(() => { renderer = create(<ChatMarkdown text="![plot](https://example.org/a.png)" />); });
    expect(renderer.root.findAllByType('img')).toHaveLength(0);
    expect(JSON.stringify(renderer.toJSON())).toContain('plot');
    expect(mocks.resolve).not.toHaveBeenCalled();
  });

  it('resolves local references with message identity and opens the existing viewer', async () => {
    await render('/tmp/a.png');
    expect(mocks.resolve).toHaveBeenCalledWith({ sessionId: 's1', ts: '2026-10-15T12:00:00Z', src: '/tmp/a.png' });
    expect(renderer.root.findByType('img').props.src).toBe('blob:preview');
    act(() => renderer.root.findByProps({ role: 'button' }).props.onClick());
    const item = { path: 'workspace/outputs/s1/inline/a.png', name: 'plot', kind: 'image' };
    expect(mocks.open).toHaveBeenCalledWith(item, [item]);
  });

  it.each(['/tmp/a.png', 'gpu-box:/home/x/a.png', 'win-pc:C:/Users/x/a.mp4'])('keeps streaming %s as a placeholder', async (src) => {
    await render(src, '');
    expect(renderer.root.findAllByProps({ 'data-media-placeholder': true })).toHaveLength(1);
    expect(mocks.resolve).not.toHaveBeenCalled();
    expect(renderer.root.findAllByType('img')).toHaveLength(0);
  });

  it('loads external images directly even while streaming', async () => {
    await render('https://example.org/a.png', '');
    expect(renderer.root.findByType('img').props).toMatchObject({ src: 'https://example.org/a.png', referrerPolicy: 'no-referrer' });
    expect(mocks.resolve).not.toHaveBeenCalled();
    act(() => renderer.root.findByProps({ role: 'button' }).props.onClick());
    const item = { url: 'https://example.org/a.png', kind: 'image', name: 'plot' };
    expect(mocks.open).toHaveBeenCalledWith(item, [item]);
  });

  it('opens one message\'s loaded media as a group in reading order, leaving out failures', async () => {
    const text = '![one](https://example.org/1.png)\n\n![two](/tmp/a.png)\n\n![bad](https://example.org/3.png)\n\n![four](https://example.org/4.mp4)';
    await render('', undefined, text);
    act(() => renderer.root.findAllByType('img')[2].props.onError());

    act(() => renderer.root.findAllByProps({ role: 'button' })[1].props.onClick());

    const [opened, group] = mocks.open.mock.calls[0];
    expect(opened).toMatchObject({ name: 'two', path: 'workspace/outputs/s1/inline/a.png' });
    expect(group.map((item: { name: string }) => item.name)).toEqual(['one', 'two', 'four']);
    expect(group[1]).toBe(opened);
  });

  it('uses metadata-only video without autoplay or poster prefetch for external URLs', async () => {
    await render('https://example.org/a.mp4');
    expect(renderer.root.findByType('video').props).toMatchObject({ preload: 'metadata', src: 'https://example.org/a.mp4' });
    expect(renderer.root.findByType('video').props.autoPlay).toBeUndefined();
  });

  it.each(['https://127.0.0.1/a.png', 'http://example.org/a.png'])('renders blocked %s as a plain link', async (src) => {
    await render(src);
    expect(renderer.root.findAllByType('img')).toHaveLength(0);
    expect(renderer.root.findByType('a').props.href).toBe(src);
    expect(mocks.resolve).not.toHaveBeenCalled();
  });

  it('rejects unsupported external extensions without loading them', async () => {
    await render('https://example.org/a.pdf');
    expect(renderer.root.findAllByType('img')).toHaveLength(0);
    expect(JSON.stringify(renderer.toJSON())).toContain('Unsupported image or video format.');
    expect(mocks.resolve).not.toHaveBeenCalled();
  });

  it('does not make dangerous schemes clickable', async () => {
    await render('javascript:alert(1)');
    expect(renderer.root.findAllByType('a')).toHaveLength(0);
    expect(mocks.resolve).not.toHaveBeenCalled();
  });

  it.each(['/tmp/a.png', 'https://example.org/a.png'])('defers %s until near the viewport', async (src) => {
    mocks.near = false;
    await render(src);
    expect(renderer.root.findAllByType('img')).toHaveLength(0);
    expect(mocks.resolve).not.toHaveBeenCalled();
    await act(async () => { setNear(true); });
    expect(renderer.root.findAllByType('img')).toHaveLength(1);
  });

  it('shows a localized device failure and retries for a new message identity', async () => {
    mocks.resolve.mockResolvedValueOnce({ error: { code: 'offline', reason: 'internal detail' } });
    await render('gpu-box:/home/x/a.png');
    expect(JSON.stringify(renderer.toJSON())).toContain('Device offline');
    expect(JSON.stringify(renderer.toJSON())).not.toContain('internal detail');
    await act(async () => { renderer.update(<Message src="gpu-box:/home/x/a.png" ts="2026-10-15T12:01:00Z" />); });
    expect(renderer.root.findAllByType('img')).toHaveLength(1);
  });

  it('shows failed downloads and image decoding as load failures', async () => {
    mocks.downloadFailed = true;
    await render('/tmp/a.png');
    expect(JSON.stringify(renderer.toJSON())).toContain('Could not load media.');
    mocks.downloadFailed = false;
    await act(async () => { renderer.update(<Message src="https://example.org/a.png" />); });
    act(() => renderer.root.findByType('img').props.onError());
    expect(JSON.stringify(renderer.toJSON())).toContain('Could not load media.');
  });
});
