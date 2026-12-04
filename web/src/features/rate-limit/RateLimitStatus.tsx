import { forwardRef, type ButtonHTMLAttributes } from 'react';
import '@/design/content-surfaces.css';
import { Popover } from '@/design/Popover';
import { MBottomSheet } from '@/design';
import { MC, MONO } from '@/design/mobile-tokens';
import { useVocab } from '@/i18n';
import type { RateLimitView } from './rate-limit-vm';
import { RateLimitDetails, type QuotaDetailsProps } from './QuotaGateDetails';

interface StatusProps {
  status: RateLimitView | null;
}

// Radix Popover.Trigger (asChild) injects its interaction props (onClick, aria-*, data-state)
// into this element — they MUST be spread onto the real <button> or the popover never opens.
//
// Rail banner trigger — the left rail stacks throttle and approvals in one attention zone above the
// footer, so this keeps the approvals banner's SHAPE (full-width row, pulsing dot, label). A quiet
// banner (near a limit, or released) drops the fill so held work still stands out.
const RailBannerTrigger = forwardRef<
  HTMLButtonElement,
  { label: string; quiet: boolean } & ButtonHTMLAttributes<HTMLButtonElement>
>(function RailBannerTrigger({ label, quiet, ...triggerProps }, ref) {
  const L = useVocab();
  return (
    <button
      ref={ref}
      type="button"
      {...triggerProps}
      className={`content-surface ${triggerProps.className ?? ''}`}
      aria-label={L.rlStatusAria}
      title={label}
      data-quota-banner={quiet ? 'quiet' : 'waiting'}
      style={{
        width: '100%',
        // Same fixed height as the approvals banner stacked beneath it (LeftRail attention zone).
        height: 34,
        padding: '0 12px',
        // Unfilled, the quiet banner needs an ink-derived edge: the pale fill tone vanishes on the rail.
        border: quiet
          ? '1px solid color-mix(in srgb, var(--pill-waiting-fg) 45%, transparent)'
          : '1px solid var(--pill-waiting-bg)',
        background: quiet ? 'transparent' : 'var(--pill-waiting-bg)',
        color: 'var(--pill-waiting-fg)',
        borderRadius: 'var(--r-control)',
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        cursor: 'pointer',
        textAlign: 'left',
        // A status line, not code: the UI face, like the approvals card beside it.
        font: '550 12.5px var(--font-ui)',
      }}
    >
      <span
        aria-hidden="true"
        style={{ width: 7, height: 7, borderRadius: '50%', background: 'var(--pill-waiting-fg)', flex: 'none', opacity: quiet ? 0.5 : 1 }}
      />
      <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        {label}
      </span>
    </button>
  );
});

export function RailRateLimitStatus({
  status, onAdjust, onOpenSession,
}: StatusProps & Pick<QuotaDetailsProps, 'onAdjust' | 'onOpenSession'>): JSX.Element | null {
  if (!status) return null;
  return (
    <Popover trigger={<RailBannerTrigger label={status.label} quiet={status.tone === 'quiet'} />} side="top" align="center">
      <RateLimitDetails status={status} onAdjust={onAdjust} onOpenSession={onOpenSession} />
    </Popover>
  );
}

export function MobileRateLimitStatus({
  status,
  onOpen,
}: StatusProps & { onOpen: () => void }): JSX.Element | null {
  const L = useVocab();
  if (!status) return null;
  return (
    <button
      type="button"
      className="content-surface"
      aria-label={L.rlStatusAria}
      title={status.label}
      onClick={onOpen}
      style={{
        border: status.tone === 'quiet'
          ? `1px solid color-mix(in srgb, ${MC.amberInk} 45%, transparent)`
          : `1px solid ${MC.amberBorder}`,
        background: status.tone === 'quiet' ? 'transparent' : MC.amberBg,
        color: MC.amberText,
        borderRadius: 'var(--r-pill)',
        padding: '3px 7px',
        maxWidth: '100%',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
        font: `600 11px ${MONO}`,
        cursor: 'pointer',
      }}
    >
      {status.label}
    </button>
  );
}

export { RateLimitDetails };

export function MobileRateLimitSheet({
  status,
  onClose,
}: { status: RateLimitView; onClose: () => void }): JSX.Element {
  return (
    <MBottomSheet onClose={onClose}>
      <div style={{ padding: '2px 18px 24px' }}>
        <RateLimitDetails status={status} mobile />
      </div>
    </MBottomSheet>
  );
}
