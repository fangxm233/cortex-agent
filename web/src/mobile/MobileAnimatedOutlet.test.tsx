import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AnimatedOutletLayers, planFrameChange, routeLayers, type Frame } from './MobileAnimatedOutlet';

const frame = (key: string): Frame => ({ key, element: key });

describe('route layer stacking', () => {
  const markup = () => renderToStaticMarkup(
    <AnimatedOutletLayers
      current={frame('/m/session/chat-1')}
      retainedHome={null}
      previous={null}
      dir="forward"
      onSettled={() => {}}
    />,
  );

  it('gives each layer its own stacking context', () => {
    // Without one, a positioned child (the sticky subagent header) escapes to the shell's context
    // and paints over the incoming route mid-slide.
    expect(markup()).toMatch(/z-index:\d/);
  });

  it('never uses isolation to get that stacking context', () => {
    // `isolation:isolate` would also make the layer a backdrop root, silently turning every
    // `backdrop-filter` inside a route (floating chat header, composer, sheets) into a no-op.
    expect(markup()).not.toContain('isolation');
  });
});

describe('planFrameChange', () => {
  it('retains the home while drilling into its detail stack', () => {
    const root = frame('/m/sessions');
    const chat = frame('/m/session/chat-1');
    const plan = frame('/m/session/chat-1/plan/plan-1');

    const first = planFrameChange(root, null, chat);
    expect(first).toEqual({ current: chat, retainedHome: root, returningToRetained: false });
    expect(planFrameChange(chat, root, plan)).toEqual({
      current: plan,
      retainedHome: root,
      returningToRetained: false,
    });
  });

  it('returns to the exact retained home, panel open or closed', () => {
    const root = frame('/m/sessions');
    const detail = frame('/m/approvals');

    for (const destination of ['/m/project', '/m/sessions', '/m/project/']) {
      const result = planFrameChange(detail, root, frame(destination));
      expect(result.current).toBe(root);
      expect(result).toEqual({ current: root, retainedHome: null, returningToRetained: true });
    }
  });

  it('keeps the retained home through cross-linked drill-in screens', () => {
    const root = frame('/m/sessions');
    const approvals = frame('/m/approvals');
    const chat = frame('/m/session/chat-1');

    expect(planFrameChange(approvals, root, chat)).toEqual({
      current: chat,
      retainedHome: root,
      returningToRetained: false,
    });
  });
});

describe('going back to the retained home', () => {
  // Ids count up as frames are made, as useAnimatedFrames hands them out.
  const home: Frame = { key: '/m/sessions', element: 'home', id: '0' };
  const chat: Frame = { key: '/m/session/chat-1', element: 'chat', id: '1' };
  const noop = () => {};
  const order = (layers: ReturnType<typeof routeLayers>) => layers.map((layer) => `${layer.role}:${layer.frame.key}`);

  it('keeps the home layer first in the DOM, so React never moves it and its list keeps its scroll', () => {
    // React moves a keyed child that comes back out of order, and a moved DOM node drops the
    // scroll offset of the scroller inside it: the session list returned scrolled to the top.
    const inChat = routeLayers({ current: chat, retainedHome: home, previous: null, dir: 'forward', onSettled: noop });
    const slidingBack = routeLayers({ current: home, retainedHome: null, previous: chat, dir: 'back', onSettled: noop });
    const settled = routeLayers({ current: home, retainedHome: null, previous: null, dir: 'back', onSettled: noop });

    expect(order(inChat)).toEqual(['retained:/m/sessions', 'current:/m/session/chat-1']);
    expect(order(slidingBack)).toEqual(['current:/m/sessions', 'previous:/m/session/chat-1']);
    expect(order(settled)).toEqual(['current:/m/sessions']);
  });

  it('keeps the drill-in order too, so the home is not moved on the way in either', () => {
    const sliding = routeLayers({ current: chat, retainedHome: home, previous: home, dir: 'forward', onSettled: noop });
    expect(order(sliding)).toEqual(['previous:/m/sessions', 'current:/m/session/chat-1']);
  });

  it('paints the returning home over the screen sliding out, though it comes first in the DOM', () => {
    const html = renderToStaticMarkup(
      <AnimatedOutletLayers current={home} retainedHome={null} previous={chat} dir="back" onSettled={noop} />,
    );
    const layers = [...html.matchAll(/data-route-layer="(\w+)"[^>]*z-index:(\d)/g)].map((m) => [m[1], m[2]]);
    expect(layers).toEqual([['current', '1'], ['previous', '0']]);
  });
});
