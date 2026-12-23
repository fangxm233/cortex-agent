import { createContext, useContext } from 'react';

// Whether the surface this component sits in is the one on screen. The phone keeps the screens
// it drilled in from mounted but hidden (mobile/MobileAnimatedOutlet), so going back restores them
// as they were; such a hidden screen must not act as if the user were looking at it: no overlay
// over the screen in front, no hold on the back button, no "read" stamp. Everything outside such a
// stack (the desktop, a dialog, a test) is on screen, which is the default.

export const ScreenActiveContext = createContext(true);

export function useScreenActive(): boolean {
  return useContext(ScreenActiveContext);
}
