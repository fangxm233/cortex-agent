import { useContext, useLayoutEffect, useRef, useState, type CSSProperties, type ContextType, type ReactNode } from 'react';
import { UNSAFE_LocationContext, useLocation, useNavigationType, useOutlet } from 'react-router-dom';
import { mobileHomeView, mobileScreenKey } from './mobile-route-manifest';
import { prefersReducedMotion } from '@/theme';
import { ScreenActiveContext } from '@/design/screen-active';
import { MC } from './ui/kit';

export interface Frame {
  /** Screen key of the path the frame shows. */
  key: string;
  element: ReactNode;
  /** React identity of the layer; defaults to `key`. A re-pointed screen keeps its own. */
  id?: string;
}

/** Navigation state for a `replace` that re-points the current screen at a new path instead of
 *  swapping in a new one — a new-session draft becoming the session its first message created,
 *  with the screen (and what it holds for that message) staying put. */
export const SAME_SCREEN_STATE = { sameScreen: true } as const;

function keepsScreen(navType: NavType, state: unknown): boolean {
  return navType === 'REPLACE' && (state as { sameScreen?: unknown } | null)?.sameScreen === true;
}

type NavType = 'PUSH' | 'POP' | 'REPLACE';
export type SlideDir = 'forward' | 'back';

function planTransition(
  navType: NavType,
  reduceMotion: boolean,
  returningToRetained: boolean,
): { animate: false } | { animate: true; dir: SlideDir } {
  if (reduceMotion) return { animate: false };
  if (returningToRetained) return { animate: true, dir: 'back' };
  if (navType === 'REPLACE') return { animate: false };
  return { animate: true, dir: navType === 'POP' ? 'back' : 'forward' };
}

function sameScreen(left: string, right: string): boolean {
  return mobileScreenKey(left) === mobileScreenKey(right);
}

function isHome(key: string): boolean {
  return mobileHomeView(key) !== null;
}

/** Screens kept mounted under the one on screen, besides the home. Each holds a live screen (a chat
 *  with its transcript), so the stack is bounded: past this the oldest drill-in is rebuilt on return. */
export const MAX_RETAINED_SCREENS = 5;

/** Oldest first; the home, when retained, stays at the bottom whatever the cap drops. */
function capRetained(retained: Frame[]): Frame[] {
  const home = retained.filter((frame) => isHome(frame.key));
  const rest = retained.filter((frame) => !isHome(frame.key));
  return [...home, ...rest.slice(Math.max(0, rest.length - MAX_RETAINED_SCREENS))];
}

function lastIndexOfScreen(retained: readonly Frame[], key: string): number {
  for (let i = retained.length - 1; i >= 0; i -= 1) if (sameScreen(retained[i].key, key)) return i;
  return -1;
}

export interface FrameChange {
  current: Frame;
  /** Screens kept mounted (hidden) under the current one, oldest first. */
  retained: Frame[];
  returningToRetained: boolean;
}

// The screens the user drilled in through stay mounted (hidden) as a stack, so going back restores
// each as it was left (a chat's scroll and loaded history, the memory folders opened, a settings
// page's scroll) instead of rebuilding it. Pushing keeps the screen being left. Going back (a pop,
// or the replace that stands in for one when there is no history) returns to the newest retained
// frame of that screen and drops every frame above it. A push to a screen that is already held
// (the plan page's Reject, which opens its chat again) brings that frame forward rather than
// running a second copy of the same chat. The home is the stack's root: any way of reaching it
// returns to the retained one and clears the stack.
export function planFrameChange(
  current: Frame,
  retained: readonly Frame[],
  destination: Frame,
  navType: NavType = 'PUSH',
): FrameChange {
  const held = lastIndexOfScreen(retained, destination.key);
  if (isHome(destination.key)) {
    return held >= 0
      ? { current: retained[held], retained: [], returningToRetained: true }
      : { current: destination, retained: [], returningToRetained: false };
  }
  // A push keeps the screen being left; so does leaving the home by any route. A pop or replace
  // leaves the current entry behind in history, so its frame goes.
  const keepsCurrent = navType === 'PUSH' || isHome(current.key);
  if (held >= 0) {
    const below = navType === 'PUSH' ? retained.filter((_, i) => i !== held) : retained.slice(0, held);
    return {
      current: retained[held],
      retained: capRetained(keepsCurrent ? [...below, current] : below),
      returningToRetained: true,
    };
  }
  return {
    current: destination,
    retained: capRetained(keepsCurrent ? [...retained, current] : [...retained]),
    returningToRetained: false,
  };
}

function slideAnimClasses(dir: SlideDir): { incoming: string; outgoing: string } {
  return dir === 'forward'
    ? { incoming: 'animate-slide-in-right', outgoing: 'animate-slide-out-left' }
    : { incoming: 'animate-slide-in-left', outgoing: 'animate-slide-out-right' };
}

// The layer needs its own stacking context: layers are absolute with z-index auto, so without one a
// positioned child (the sticky subagent header) escapes to the shell's context and paints OVER the
// incoming route -- visible as a flash in the gap between the 160ms outgoing slide and the 200ms
// incoming one, where the outgoing layer has dropped its transform (and with it the stacking
// context) but is not unmounted yet.
//
// It must be `z-index: 0` and NOT `isolation: isolate`: isolation also makes the layer a BACKDROP
// ROOT, which silently turns every `backdrop-filter` inside the route into a no-op — the floating
// chat header and composer then read as flat translucent panes with sharp text showing through.
// A z-index stacking context solves the escape problem without capping the backdrop.
//
// Each layer carries the mesh ground itself rather than letting the shell's show through: during a
// slide the outgoing and incoming layers overlap, so a transparent layer would read as two screens
// printed on top of each other. `--app-backdrop` bottoms out in a solid colour, so it occludes.
//
// The current layer gets `z-index: 1` so it paints over the others whatever its place in the DOM
// (see routeLayers for why the DOM order follows age, not role).
const layerStyle: CSSProperties = {
  position: 'absolute',
  inset: 0,
  background: MC.backdrop,
  zIndex: 0,
};

const currentStyle: CSSProperties = { ...layerStyle, zIndex: 1 };

const retainedStyle: CSSProperties = {
  ...layerStyle,
  visibility: 'hidden',
  pointerEvents: 'none',
};

function useAnimatedFrames(pathname: string, navType: NavType, state: unknown, outlet: ReactNode) {
  // Layer ids stay unique even when a re-pointed screen's old path is opened again beside it.
  const nextId = useRef(0);
  const frameAt = (path: string): Frame => ({ key: mobileScreenKey(path), element: outlet, id: `${nextId.current++}` });
  const [current, setCurrent] = useState<Frame>(() => frameAt(pathname));
  const [retained, setRetained] = useState<Frame[]>([]);
  const [previous, setPrevious] = useState<Frame | null>(null);
  const [dir, setDir] = useState<SlideDir>('forward');

  useLayoutEffect(() => {
    // Opening or closing the Projects panel keeps the same home screen; only a new screen swaps.
    if (sameScreen(pathname, current.key)) return;
    if (keepsScreen(navType, state)) {
      setCurrent({ ...current, key: mobileScreenKey(pathname), element: outlet });
      return;
    }
    const destination = frameAt(pathname);
    const change = planFrameChange(current, retained, destination, navType);
    const plan = planTransition(navType, prefersReducedMotion(), change.returningToRetained);
    setRetained(change.retained);
    setPrevious(plan.animate ? current : null);
    if (plan.animate) setDir(plan.dir);
    setCurrent(change.current);
    // Each destination path is processed once with the current frame snapshot.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathname]);

  return { current, retained, previous, dir, onSettled: () => setPrevious(null) };
}

type RouterLocation = ContextType<typeof UNSAFE_LocationContext>;
/** The router location a layer's screen sees. */
export type FrameLocation = (frame: Frame) => RouterLocation;

/**
 * Each layer sees the location it last had while it was on screen, not the live one. A screen kept
 * behind another would otherwise read the screen in front's path, query and state (the approvals
 * page resetting its cards, a hidden chat consuming the plan page's Reject state) and re-render on
 * every navigation. The current layer sees the live location once it belongs to it; in the one
 * render between a navigation and the frame swap it keeps its own.
 */
function useFrameLocations(current: Frame, alive: readonly Frame[]): FrameLocation {
  const live = useContext(UNSAFE_LocationContext);
  const seen = useRef(new Map<string, RouterLocation>());
  if (sameScreen(live.location.pathname, current.key)) seen.current.set(layerKey(current), live);
  const keep = new Set(alive.map(layerKey));
  for (const id of seen.current.keys()) if (!keep.has(id)) seen.current.delete(id);
  return (frame) => seen.current.get(layerKey(frame)) ?? live;
}

export interface RouteLayerProps {
  frame: Frame;
  role: 'retained' | 'previous' | 'current';
  className?: string;
  hidden?: boolean;
  onAnimationEnd?: () => void;
}

function RouteLayer({ frame, role, className, hidden, onAnimationEnd, location }: RouteLayerProps & { location?: RouterLocation }) {
  // The providers wrap every layer alike, so a layer changing role never changes the tree shape
  // under it (which would remount the screen).
  const screen = (
    <ScreenActiveContext.Provider value={role === 'current'}>
      {frame.element}
    </ScreenActiveContext.Provider>
  );
  return (
    <div
      data-route-layer={role}
      data-route-key={frame.key}
      className={className}
      style={hidden ? retainedStyle : role === 'current' ? currentStyle : layerStyle}
      aria-hidden={role === 'current' ? undefined : true}
      onAnimationEnd={onAnimationEnd}
    >
      {location
        ? <UNSAFE_LocationContext.Provider value={location}>{screen}</UNSAFE_LocationContext.Provider>
        : screen}
    </div>
  );
}

const layerKey = (frame: Frame): string => frame.id ?? frame.key;

/** Creation order of a frame: ids count up as frames are made. */
function frameAge(frame: Frame): number {
  return frame.id === undefined ? Number.NaN : Number(frame.id);
}

/** Oldest first; frames without a numeric id keep the order they came in. */
function byAge(a: RouteLayerProps, b: RouteLayerProps): number {
  const diff = frameAge(a.frame) - frameAge(b.frame);
  return Number.isNaN(diff) ? 0 : diff;
}

/**
 * The layers to draw, oldest first. Their DOM order must not change while they live: React moves a
 * keyed child it finds out of order, and a moved DOM node loses the scroll offsets inside it. Ordered
 * by role (retained, previous, current), going back to a retained screen made it jump from first to
 * last, so the session list came back scrolled to the top. Ordered by age (ids count up as frames
 * are made, and a frame keeps its id for life), every live layer keeps its place: a new frame always
 * lands last, a returning one stays where it was, and z-index keeps the current layer on top.
 */
export function routeLayers({ current, retained, previous, dir, onSettled }: {
  current: Frame;
  retained: readonly Frame[];
  previous: Frame | null;
  dir: SlideDir;
  onSettled: () => void;
}): RouteLayerProps[] {
  const classes = slideAnimClasses(dir);
  const shown = new Set([layerKey(current), ...(previous ? [layerKey(previous)] : [])]);
  const layers: RouteLayerProps[] = [];
  for (const frame of retained) {
    if (shown.has(layerKey(frame))) continue;
    shown.add(layerKey(frame));
    layers.push({ frame, role: 'retained', hidden: true });
  }
  if (previous) layers.push({ frame: previous, role: 'previous', className: classes.outgoing });
  layers.push({
    frame: current,
    role: 'current',
    className: previous ? classes.incoming : undefined,
    onAnimationEnd: previous ? onSettled : undefined,
  });
  return layers.sort(byAge);
}

export function AnimatedOutletLayers(props: {
  current: Frame;
  retained: readonly Frame[];
  previous: Frame | null;
  dir: SlideDir;
  onSettled: () => void;
  /** Inside a router: the location each layer sees (see useFrameLocations). */
  locationOf?: FrameLocation;
}) {
  return (
    <div style={{ position: 'relative', height: '100%', overflow: 'hidden' }}>
      {routeLayers(props).map((layer) => (
        <RouteLayer key={layerKey(layer.frame)} {...layer} location={props.locationOf?.(layer.frame)} />
      ))}
    </div>
  );
}

export function AnimatedOutlet() {
  const location = useLocation();
  const navType = useNavigationType();
  const outlet = useOutlet();
  const frames = useAnimatedFrames(location.pathname, navType, location.state, outlet);
  const alive = [...frames.retained, frames.current, ...(frames.previous ? [frames.previous] : [])];
  const locationOf = useFrameLocations(frames.current, alive);
  return <AnimatedOutletLayers {...frames} locationOf={locationOf} />;
}
