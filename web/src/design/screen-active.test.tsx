// A screen kept mounted behind the one on screen draws no overlay: the overlay layer sits above
// every screen, so the hidden screen's sheet would cover the one in front.
import { act, create } from 'react-test-renderer';
import { describe, expect, it } from 'vitest';
import { MobileOverlayPortal } from './mobile-overlay-host';
import { ScreenActiveContext, useScreenActive } from './screen-active';

function Probe() {
  return <span data-on-screen={String(useScreenActive())} />;
}

describe('screen active', () => {
  it('is on screen unless a screen stack says otherwise', () => {
    let tree!: ReturnType<typeof create>;
    act(() => { tree = create(<Probe />); });
    expect(tree.root.findByType('span').props['data-on-screen']).toBe('true');
  });

  it('draws a hidden screen\'s overlay only once its screen is back', () => {
    const at = (active: boolean) => (
      <ScreenActiveContext.Provider value={active}>
        <MobileOverlayPortal><div data-sheet="" /></MobileOverlayPortal>
      </ScreenActiveContext.Provider>
    );
    let tree!: ReturnType<typeof create>;
    act(() => { tree = create(at(false)); });
    expect(tree.root.findAll((n) => n.props['data-sheet'] !== undefined)).toHaveLength(0);
    act(() => tree.update(at(true)));
    expect(tree.root.findAll((n) => n.props['data-sheet'] !== undefined)).toHaveLength(1);
  });
});
