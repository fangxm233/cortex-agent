import type { SVGProps } from 'react';

// Line glyphs for the agenda surfaces. All inherit `currentColor`; the caller owns color and size.

const STROKE = {
  fill: 'none', stroke: 'currentColor', strokeLinecap: 'round', strokeLinejoin: 'round',
} as const satisfies SVGProps<SVGSVGElement>;

function Svg({ size, strokeWidth = 1.6, children }: { size: number; strokeWidth?: number; children: React.ReactNode }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true" {...STROKE} strokeWidth={strokeWidth}
      style={{ display: 'block', flex: 'none' }}>
      {children}
    </svg>
  );
}

/** The top-bar key: a page with two rings and a day block. Drawn on the 24px tool frame. */
export function CalendarGlyph({ size = 17 }: { size?: number }): JSX.Element {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" {...STROKE} strokeWidth={1.7}>
      <rect x="3.5" y="5" width="17" height="15.5" rx="2.5" />
      <path d="M3.5 10h17M8 3v4M16 3v4" />
      <path d="M8 14h2M14 14h2M8 17h2" />
    </svg>
  );
}

export function FlagGlyph({ size = 11 }: { size?: number }): JSX.Element {
  return <Svg size={size}><path d="M3.5 14V2.5M3.5 3h8l-1.8 3 1.8 3h-8" /></Svg>;
}

export function RepeatGlyph({ size = 10 }: { size?: number }): JSX.Element {
  return (
    <Svg size={size} strokeWidth={1.7}>
      <path d="M2.5 7V6a2.5 2.5 0 0 1 2.5-2.5h7.5M10.5 1.5l2 2-2 2" />
      <path d="M13.5 9v1a2.5 2.5 0 0 1-2.5 2.5H3.5M5.5 14.5l-2-2 2-2" />
    </Svg>
  );
}

const CHEVRON = {
  left: 'M10 3.5 5.5 8l4.5 4.5', right: 'M6 3.5 10.5 8 6 12.5', up: 'M3.5 10 8 5.5l4.5 4.5', down: 'M3.5 6 8 10.5 12.5 6',
} as const;

export function ChevronGlyph({ dir, size = 13 }: { dir: keyof typeof CHEVRON; size?: number }): JSX.Element {
  return <Svg size={size} strokeWidth={1.8}><path d={CHEVRON[dir]} /></Svg>;
}

/** The top bar's toothed cog, on the 24px tool frame: a ring of short strokes reads as a sun here. */
export function GearGlyph({ size = 15 }: { size?: number }): JSX.Element {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" {...STROKE} strokeWidth={1.8}
      style={{ display: 'block', flex: 'none' }}>
      <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  );
}

export function CloseGlyph({ size = 13 }: { size?: number }): JSX.Element {
  return <Svg size={size} strokeWidth={1.8}><path d="m4.5 4.5 7 7m0-7-7 7" /></Svg>;
}

export function PinGlyph({ size = 11 }: { size?: number }): JSX.Element {
  return (
    <Svg size={size} strokeWidth={1.5}>
      <path d="M8 14.5s4.5-4.2 4.5-7.8a4.5 4.5 0 0 0-9 0c0 3.6 4.5 7.8 4.5 7.8Z" />
      <circle cx="8" cy="6.6" r="1.6" />
    </Svg>
  );
}

export function MoreGlyph({ size = 14 }: { size?: number }): JSX.Element {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true" fill="currentColor" style={{ display: 'block' }}>
      <circle cx="3.5" cy="8" r="1.3" /><circle cx="8" cy="8" r="1.3" /><circle cx="12.5" cy="8" r="1.3" />
    </svg>
  );
}

export function CheckGlyph({ size = 10 }: { size?: number }): JSX.Element {
  return <Svg size={size} strokeWidth={2.2}><path d="m3.5 8.5 3 3 6-7" /></Svg>;
}
