import type { PathSuggestion } from './path-picker';

// Row glyphs for the path picker, in the composer's 16-unit line-art family: a folder, a page, and
// a small screen for a device. Muted stroke — the name carries the row.

export function PathGlyph({ kind, size = 13, color = 'var(--proto-muted)' }: {
  kind: PathSuggestion['kind'];
  size?: number;
  color?: string;
}): JSX.Element {
  const common = {
    width: size, height: size, viewBox: '0 0 16 16', fill: 'none', stroke: color, strokeWidth: 1.4,
    strokeLinejoin: 'round', 'aria-hidden': true, style: { flex: 'none' },
  } as const;
  if (kind === 'file') {
    return <svg {...common}><path d="M4 1.8h5.2L12.2 4.8v9.4H4z" /><path d="M9 1.8v3.2h3.2" /></svg>;
  }
  if (kind === 'device') {
    return <svg {...common}><rect x="2" y="3" width="12" height="8" rx="1.5" /><path d="M6 14h4M8 11v3" /></svg>;
  }
  return (
    <svg {...common}>
      <path d="M2 12.5v-8A1.5 1.5 0 0 1 3.5 3h2.8l1.4 1.6h4.8A1.5 1.5 0 0 1 14 6.1v6.4a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 12.5z" />
    </svg>
  );
}
