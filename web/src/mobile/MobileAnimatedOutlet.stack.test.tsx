// Going back on the phone returns to the screen as it was left: the same mounted instance, kept
// hidden while the user was deeper in, rather than a rebuilt one.
import { useEffect, useState } from 'react';
import { MemoryRouter, Route, Routes, useLocation, useNavigate, type NavigateFunction } from 'react-router-dom';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { describe, expect, it } from 'vitest';
import { useScreenActive } from '@/design/screen-active';
import { AnimatedOutlet } from './MobileAnimatedOutlet';

describe('animated outlet keeps the screens it drilled through', () => {
  const mounts: Record<string, number> = {};
  const active: Record<string, boolean> = {};
  const seenPath: Record<string, string> = {};
  let navigate!: NavigateFunction;

  function Screen({ name }: { name: string }) {
    // Mounted once per screen instance: a rebuild on the way back would count twice.
    useState(() => { mounts[name] = (mounts[name] ?? 0) + 1; return 0; });
    const onScreen = useScreenActive();
    active[name] = onScreen;
    seenPath[name] = useLocation().pathname;
    return <div data-screen={name} />;
  }

  function Nav() {
    const go = useNavigate();
    useEffect(() => { navigate = go; }, [go]);
    return null;
  }

  function app() {
    return (
      <MemoryRouter initialEntries={['/m/sessions']}>
        <Nav />
        <Routes>
          <Route element={<AnimatedOutlet />}>
            <Route path="/m/sessions" element={<Screen name="home" />} />
            <Route path="/m/session/:id" element={<Screen name="chat" />} />
            <Route path="/m/session/:id/plan/:plan" element={<Screen name="plan" />} />
          </Route>
        </Routes>
      </MemoryRouter>
    );
  }

  it('comes back to the same chat instance from a plan, hidden but mounted meanwhile', () => {
    for (const key of Object.keys(mounts)) delete mounts[key];
    let tree!: ReactTestRenderer;
    act(() => { tree = create(app()); });
    act(() => navigate('/m/session/a'));
    act(() => navigate('/m/session/a/plan/p'));
    expect(mounts).toEqual({ home: 1, chat: 1, plan: 1 });
    expect(active).toMatchObject({ home: false, chat: false, plan: true });
    // A screen kept behind the plan still sees its own path, not the plan's.
    expect(seenPath).toEqual({ home: '/m/sessions', chat: '/m/session/a', plan: '/m/session/a/plan/p' });

    act(() => navigate(-1));
    expect(mounts.chat).toBe(1);
    expect(active.chat).toBe(true);
    const routeKeys = () => tree.root.findAll((n) => n.type === 'div' && n.props['data-route-key'] !== undefined)
      .map((n) => `${n.props['data-route-layer']}:${n.props['data-route-key']}`);
    expect(routeKeys()).toContain('current:/m/session/a');

    act(() => navigate(-1));
    expect(mounts).toEqual({ home: 1, chat: 1, plan: 1 });
    expect(active.home).toBe(true);
    act(() => tree.unmount());
  });
});
