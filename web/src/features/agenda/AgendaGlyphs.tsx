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

// The editor's row icons, one per property (time, zone, repeat, reminders, place, project, notes).

export function ClockGlyph({ size = 15 }: { size?: number }): JSX.Element {
  return <Svg size={size} strokeWidth={1.4}><circle cx="8" cy="8" r="5.8" /><path d="M8 4.8V8l2.2 1.5" /></Svg>;
}

export function GlobeGlyph({ size = 15 }: { size?: number }): JSX.Element {
  return <Svg size={size} strokeWidth={1.4}><circle cx="8" cy="8" r="5.8" /><path d="M2.4 8h11.2M8 2.2c1.7 1.6 2.4 3.6 2.4 5.8S9.7 12.2 8 13.8M8 2.2C6.3 3.8 5.6 5.8 5.6 8s.7 4.2 2.4 5.8" /></Svg>;
}

export function BellGlyph({ size = 15 }: { size?: number }): JSX.Element {
  return <Svg size={size} strokeWidth={1.4}><path d="M4.2 11.2V7.4a3.8 3.8 0 0 1 7.6 0v3.8l1 1.3H3.2l1-1.3M6.6 14h2.8" /></Svg>;
}

export function PlaceGlyph({ size = 15 }: { size?: number }): JSX.Element {
  return <Svg size={size} strokeWidth={1.4}><path d="M8 14s4.6-4.2 4.6-7.6a4.6 4.6 0 0 0-9.2 0C3.4 9.8 8 14 8 14Z" /><circle cx="8" cy="6.4" r="1.6" /></Svg>;
}

export function FolderGlyph({ size = 15 }: { size?: number }): JSX.Element {
  return <Svg size={size} strokeWidth={1.4}><path d="M2.4 4.4c0-.6.5-1 1-1h3l1.4 1.5h4.8c.6 0 1 .4 1 1v6.2c0 .6-.4 1-1 1H3.4c-.5 0-1-.4-1-1Z" /></Svg>;
}

export function NotesGlyph({ size = 15 }: { size?: number }): JSX.Element {
  return <Svg size={size} strokeWidth={1.4}><path d="M3 4h10M3 8h10M3 12h6.5" /></Svg>;
}

export function DateGlyph({ size = 13 }: { size?: number }): JSX.Element {
  return <Svg size={size} strokeWidth={1.4}><rect x="2.5" y="3.4" width="11" height="10" rx="1.8" /><path d="M2.5 6.6h11M5.5 2v2.6M10.5 2v2.6" /></Svg>;
}

export function PlusSmallGlyph({ size = 11 }: { size?: number }): JSX.Element {
  return <Svg size={size} strokeWidth={1.7}><path d="M8 3v10M3 8h10" /></Svg>;
}
