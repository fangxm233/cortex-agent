import { useState, type CSSProperties, type ReactNode } from 'react';
import '@/design/content-surfaces.css';
import { MC, MONO } from '@/design/mobile-tokens';
import { fmt, useVocab } from '@/i18n';
import type { QuotaAccountView, QuotaHeldView, QuotaWindowView, RateLimitView } from './rate-limit-vm';
import { RELEASE_PRESETS_SEC, releasePresetLabel } from './rate-limit-vm';
import { useQuotaActions } from './useRateLimitStatus';

export interface QuotaDetailsProps {
  status: RateLimitView;
  mobile?: boolean;
  /** Opens the usage settings where thresholds are edited; absent where there is none. */
  onAdjust?: () => void;
  onOpenSession?: (projectId: string, sessionId: string) => void;
}

interface Palette { ink: string; muted: string; line: string; amber: string; danger: string; accent: string }

function palette(mobile: boolean): Palette {
  return mobile
    ? { ink: MC.ink, muted: MC.muted, line: MC.hairline, amber: MC.amberText, danger: 'var(--proto-danger)', accent: MC.amberText }
    : { ink: 'var(--proto-ink)', muted: 'var(--proto-muted)', line: 'var(--proto-line)', amber: 'var(--pill-waiting-fg)', danger: 'var(--proto-danger)', accent: 'var(--proto-accent)' };
}

const SMALL: CSSProperties = { font: `500 11px ${MONO}` };

function pillButton(color: string, busy = false): CSSProperties {
  return {
    border: `1px solid ${color}`, background: 'transparent', color, borderRadius: 'var(--r-pill)',
    padding: '2px 8px', font: `600 11px ${MONO}`, cursor: busy ? 'progress' : 'pointer', opacity: busy ? 0.6 : 1,
  };
}

function Pill(props: { color: string; busy?: boolean; title?: string; onClick: () => void; children: ReactNode; data?: string }) {
  return (
    <button type="button" data-quota-action={props.data} title={props.title} disabled={props.busy}
      onClick={props.onClick} style={pillButton(props.color, props.busy)}>
      {props.children}
    </button>
  );
}

const STATE_FILL: Record<QuotaWindowView['state'], keyof Palette> = {
  ok: 'accent', near: 'amber', paused: 'amber', stopping: 'danger', exhausted: 'danger',
};

function Meter({ window, colors }: { window: QuotaWindowView; colors: Palette }) {
  const width = Math.max(0, Math.min(100, (window.utilization ?? 0) * 100));
  const marker = (at: number | null, color: string) => at === null ? null : (
    <span aria-hidden="true" style={{ position: 'absolute', top: -2, bottom: -2, width: 2, left: `calc(${Math.min(100, at)}% - 1px)`, background: color, opacity: 0.8 }} />
  );
  return (
    <span style={{ position: 'relative', flex: '1 1 60px', minWidth: 50, height: 4, borderRadius: 'var(--r-pill)', background: colors.line }}>
      <span style={{ position: 'absolute', inset: 0, width: `${width}%`, borderRadius: 'var(--r-pill)', background: colors[STATE_FILL[window.state]] }} />
      {marker(window.pausePercent, colors.muted)}
      {marker(window.stopPercent, colors.danger)}
    </span>
  );
}

function WindowRow({ window, colors }: { window: QuotaWindowView; colors: Palette }) {
  return (
    <div data-quota-window={window.key} style={{ marginTop: 6 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <span style={{ ...SMALL, fontWeight: 600, width: 74, flex: 'none', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{window.label}</span>
        <Meter window={window} colors={colors} />
        <span style={{ ...SMALL, fontWeight: 600, width: 44, textAlign: 'right', flex: 'none' }}>{window.percentLabel}</span>
      </div>
      <div style={{ ...SMALL, color: colors.muted, marginTop: 2 }}>
        {[window.policyLabel, window.resetLabel].filter(Boolean).join(' · ')}
      </div>
      {window.etaLabel ? <div style={{ ...SMALL, color: colors.amber, marginTop: 1 }}>{window.etaLabel}</div> : null}
    </div>
  );
}

function ReleaseControls({ account, colors, lang }: { account: QuotaAccountView; colors: Palette; lang: RateLimitView['lang'] }) {
  const L = useVocab();
  const { release } = useQuotaActions();
  const route = account.route!;
  const busy = release.isPending;
  const releaseFor = (seconds: number | null) => release.mutate({
    provider: account.provider, route, ...(seconds === null ? {} : { until: Math.floor(Date.now() / 1000) + seconds }),
  });
  return (
    <>
      {account.releaseUntilLabel ? (
        <Pill data="release" color={colors.amber} busy={busy} title={L.qgReleaseTitle} onClick={() => releaseFor(null)}>
          {account.releaseUntilLabel}
        </Pill>
      ) : null}
      {RELEASE_PRESETS_SEC.map((seconds) => (
        <Pill key={seconds} data={`release-${seconds}`} color={colors.amber} busy={busy} title={L.qgReleaseTitle} onClick={() => releaseFor(seconds)}>
          {fmt(L.qgReleaseFor, { span: releasePresetLabel(seconds, lang) })}
        </Pill>
      ))}
    </>
  );
}

function AccountActions({ account, colors, lang }: { account: QuotaAccountView; colors: Palette; lang: RateLimitView['lang'] }) {
  const L = useVocab();
  const { restore, clearOutage } = useQuotaActions();
  if (account.canRestore) {
    return (
      <>
        <span style={{ ...SMALL, color: colors.muted }}>{account.releasedUntilLabel}</span>
        <Pill data="restore" color={colors.amber} busy={restore.isPending}
          onClick={() => restore.mutate({ provider: account.provider, route: account.route! })}>{L.qgRestore}</Pill>
      </>
    );
  }
  if (account.canClearOutage) {
    return <Pill data="clear-outage" color={colors.amber} busy={clearOutage.isPending} onClick={() => clearOutage.mutate({ provider: account.key })}>{L.rlClear}</Pill>;
  }
  if (account.state === 'exhausted') return <span style={{ ...SMALL, color: colors.muted }}>{L.qgExhaustedNote}</span>;
  return account.canRelease ? <ReleaseControls account={account} colors={colors} lang={lang} /> : null;
}

function AccountBlock(props: { account: QuotaAccountView; index: number; colors: Palette; lang: RateLimitView['lang'] }) {
  const { account, colors } = props;
  const L = useVocab();
  const stateColor = account.state === 'near' || account.state === 'released' ? colors.muted : colors.amber;
  const held = account.heldReports > 0 ? `${account.stateLabel} · ${fmt(L.qgHeldReports, { n: account.heldReports })}` : account.stateLabel;
  return (
    <div data-quota-account={account.key} style={{ borderTop: props.index > 0 ? `1px solid ${colors.line}` : 'none', paddingTop: props.index > 0 ? 9 : 0, marginTop: props.index > 0 ? 9 : 0 }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', gap: 8 }}>
        <span style={{ fontSize: 11.5, fontWeight: 700 }}>{account.displayName}</span>
        <span style={{ ...SMALL, color: stateColor }}>{held}</span>
        {account.countdown ? <span style={{ ...SMALL, fontWeight: 600, color: stateColor, marginLeft: 'auto' }}>{fmt(L.qgLiftsIn, { countdown: account.countdown })}</span> : null}
      </div>
      {account.windows.map((window) => <WindowRow key={window.key} window={window} colors={colors} />)}
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, marginTop: 7 }}>
        <AccountActions account={account} colors={colors} lang={props.lang} />
      </div>
    </div>
  );
}

function HeldRow(props: { row: QuotaHeldView; colors: Palette; onOpenSession?: QuotaDetailsProps['onOpenSession'] }) {
  const L = useVocab();
  const { send, discard } = useQuotaActions();
  const [confirming, setConfirming] = useState(false);
  const { row, colors } = props;
  const busy = send.isPending || discard.isPending;
  const open = props.onOpenSession && row.projectId ? () => props.onOpenSession!(row.projectId!, row.sessionId) : undefined;
  const title = <span style={{ fontSize: 11.5, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 }}>{row.title}</span>;
  return (
    <div data-quota-held={row.sessionId} style={{ marginTop: 7 }}>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 6, minWidth: 0 }}>
        {open ? <button type="button" onClick={open} style={{ border: 0, background: 'transparent', padding: 0, color: 'inherit', cursor: 'pointer', minWidth: 0, display: 'flex' }}>{title}</button> : title}
        {row.accountName ? <span style={{ ...SMALL, color: colors.muted, flex: 'none' }}>{row.accountName}</span> : null}
      </div>
      <div style={{ ...SMALL, color: colors.muted, marginTop: 2 }}>{row.summary}</div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 4 }}>
        <Pill data="send" color={colors.amber} busy={busy} onClick={() => send.mutate({ sessionId: row.sessionId })}>{L.qgSendNow}</Pill>
        <Pill data="discard" color={confirming ? colors.danger : colors.muted} busy={busy}
          onClick={() => (confirming ? discard.mutate({ sessionId: row.sessionId }) : setConfirming(true))}>
          {confirming ? L.qgDiscardConfirm : L.qgDiscard}
        </Pill>
        {send.data?.outcome === 'busy' ? <span style={{ ...SMALL, color: colors.muted }}>{L.qgBusy}</span> : null}
      </div>
    </div>
  );
}

export function RateLimitDetails({ status, mobile = false, onAdjust, onOpenSession }: QuotaDetailsProps): JSX.Element {
  const L = useVocab();
  const colors = palette(mobile);
  return (
    <div className="content-surface" data-quota-details style={{ minWidth: mobile ? 0 : 300, maxWidth: mobile ? undefined : 380, color: colors.ink }}>
      <div style={{ display: 'flex', alignItems: 'center', marginBottom: 8 }}>
        <span style={{ fontSize: 12, fontWeight: 700 }}>{L.rlDetailsTitle}</span>
        {onAdjust ? <span style={{ marginLeft: 'auto' }}><Pill data="adjust" color={colors.muted} onClick={onAdjust}>{L.qgAdjust}</Pill></span> : null}
      </div>
      {status.accounts.map((account, index) => (
        <AccountBlock key={account.key} account={account} index={index} colors={colors} lang={status.lang} />
      ))}
      {status.held.length > 0 ? (
        <div data-quota-held-list style={{ borderTop: status.accounts.length ? `1px solid ${colors.line}` : 'none', marginTop: status.accounts.length ? 10 : 0, paddingTop: status.accounts.length ? 9 : 0 }}>
          <div style={{ fontSize: 11.5, fontWeight: 700 }}>{L.qgHeldTitle}</div>
          {status.held.map((row) => <HeldRow key={row.sessionId} row={row} colors={colors} onOpenSession={onOpenSession} />)}
        </div>
      ) : null}
    </div>
  );
}
