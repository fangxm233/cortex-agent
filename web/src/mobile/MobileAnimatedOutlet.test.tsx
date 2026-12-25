import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  AnimatedOutletLayers, MAX_RETAINED_SCREENS, planFrameChange, routeLayers, type Frame,
} from './MobileAnimatedOutlet';

const frame = (key: string): Frame => ({ key, element: key });

describe('route layer stacking', () => {
  const markup = () => renderToStaticMarkup(
    <AnimatedOutletLayers
      current={frame('/m/session/chat-1')}
      retained={[]}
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

    const first = planFrameChange(root, [], chat);
    expect(first).toEqual({ current: chat, retained: [root], returningToRetained: false });
    expect(planFrameChange(chat, [root], plan)).toEqual({
      current: plan,
      retained: [root, chat],
      returningToRetained: false,
    });
  });

  it('returns to the exact retained home, panel open or closed, and clears the stack', () => {
    const root = frame('/m/sessions');
    const chat = frame('/m/session/chat-1');
    const detail = frame('/m/approvals');

    for (const destination of ['/m/project', '/m/sessions', '/m/project/']) {
      for (const navType of ['PUSH', 'POP', 'REPLACE'] as const) {
        const result = planFrameChange(detail, [root, chat], frame(destination), navType);
        expect(result.current).toBe(root);
        expect(result).toEqual({ current: root, retained: [], returningToRetained: true });
      }
    }
  });

  it('keeps the home through a replace out of it (opening a run from the list)', () => {
    const root = frame('/m/sessions');
    const chat = frame('/m/session/chat-1');
    expect(planFrameChange(root, [], chat, 'REPLACE')).toEqual({ current: chat, retained: [root], returningToRetained: false });
  });

  it('goes back to the screen it was on, not a fresh copy, and drops what was above it', () => {
    const root = frame('/m/sessions');
    const chat = frame('/m/session/chat-1');
    const plan = frame('/m/session/chat-1/plan/plan-1');
    const sub = frame('/m/session/sub-1');

    for (const navType of ['POP', 'REPLACE'] as const) {
      const back = planFrameChange(sub, [root, chat, plan], frame('/m/session/chat-1'), navType);
      expect(back).toEqual({ current: chat, retained: [root], returningToRetained: true });
    }
  });

  it('brings a held screen forward when it is pushed again, instead of running a second copy', () => {
    // The plan page's Reject opens its chat again with a push.
    const root = frame('/m/sessions');
    const chat = frame('/m/session/chat-1');
    const plan = frame('/m/session/chat-1/plan/plan-1');

    const result = planFrameChange(plan, [root, chat], frame('/m/session/chat-1'), 'PUSH');
    expect(result.current).toBe(chat);
    expect(result).toEqual({ current: chat, retained: [root, plan], returningToRetained: true });
  });

  it('lets the screen go when a pop or replace leaves it for one not held', () => {
    const root = frame('/m/sessions');
    const lead = frame('/m/session/lead');
    const worker = frame('/m/session/worker');
    expect(planFrameChange(lead, [root], worker, 'REPLACE')).toEqual({ current: worker, retained: [root], returningToRetained: false });
    expect(planFrameChange(lead, [root], worker, 'POP')).toEqual({ current: worker, retained: [root], returningToRetained: false });
  });

  it('holds at most a few drill-in screens, dropping the oldest and never the home', () => {
    const root = frame('/m/sessions');
    let current: Frame = root;
    let retained: Frame[] = [];
    for (let i = 0; i < MAX_RETAINED_SCREENS + 3; i += 1) {
      ({ current, retained } = planFrameChange(current, retained, frame(`/m/session/s${i}`)));
    }
    expect(retained[0]).toBe(root);
    expect(retained).toHaveLength(MAX_RETAINED_SCREENS + 1);
    expect(retained.at(-1)?.key).toBe(`/m/session/s${MAX_RETAINED_SCREENS + 1}`);
  });
});

describe('going back to a retained screen', () => {
  // Ids count up as frames are made, as useAnimatedFrames hands them out.
  const home: Frame = { key: '/m/sessions', element: 'home', id: '0' };
  const chat: Frame = { key: '/m/session/chat-1', element: 'chat', id: '1' };
  const plan: Frame = { key: '/m/session/chat-1/plan/p', element: 'plan', id: '2' };
  const noop = () => {};
  const order = (layers: ReturnType<typeof routeLayers>) => layers.map((layer) => `${layer.role}:${layer.frame.key}`);

  it('keeps the home layer first in the DOM, so React never moves it and its list keeps its scroll', () => {
    // React moves a keyed child that comes back out of order, and a moved DOM node drops the
    // scroll offset of the scroller inside it: the session list returned scrolled to the top.
    const inChat = routeLayers({ current: chat, retained: [home], previous: null, dir: 'forward', onSettled: noop });
    const slidingBack = routeLayers({ current: home, retained: [], previous: chat, dir: 'back', onSettled: noop });
    const settled = routeLayers({ current: home, retained: [], previous: null, dir: 'back', onSettled: noop });

    expect(order(inChat)).toEqual(['retained:/m/sessions', 'current:/m/session/chat-1']);
    expect(order(slidingBack)).toEqual(['current:/m/sessions', 'previous:/m/session/chat-1']);
    expect(order(settled)).toEqual(['current:/m/sessions']);
  });

  it('keeps the drill-in order too, so the home is not moved on the way in either', () => {
    const sliding = routeLayers({ current: chat, retained: [home], previous: home, dir: 'forward', onSettled: noop });
    expect(order(sliding)).toEqual(['previous:/m/sessions', 'current:/m/session/chat-1']);
  });

  it('keeps every live layer in place down a deeper stack, in and out', () => {
    const inPlan = routeLayers({ current: plan, retained: [home, chat], previous: null, dir: 'forward', onSettled: noop });
    const backToChat = routeLayers({ current: chat, retained: [home], previous: plan, dir: 'back', onSettled: noop });
    expect(order(inPlan)).toEqual(['retained:/m/sessions', 'retained:/m/session/chat-1', 'current:/m/session/chat-1/plan/p']);
    expect(order(backToChat)).toEqual(['retained:/m/sessions', 'current:/m/session/chat-1', 'previous:/m/session/chat-1/plan/p']);
  });

  it('paints the returning home over the screen sliding out, though it comes first in the DOM', () => {
    const html = renderToStaticMarkup(
      <AnimatedOutletLayers current={home} retained={[]} previous={chat} dir="back" onSettled={noop} />,
    );
    const layers = [...html.matchAll(/data-route-layer="(\w+)"[^>]*z-index:(\d)/g)].map((m) => [m[1], m[2]]);
    expect(layers).toEqual([['current', '1'], ['previous', '0']]);
  });
});
