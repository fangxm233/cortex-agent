import type { CSSProperties } from 'react';
import type { NoticeAction } from '@cortex-agent/ui-contract';
import { MENU_FOCUS } from '@/design/MenuChrome';
import { fmt, type Lang, type Vocab, useVocab } from '@/i18n';
import { clockOrDate } from '@/i18n/time-format';
import { useQuotaActions } from '@/features/rate-limit';
import { windowLabel } from '@/features/usage/usage-vm';

type QuotaPaused = Extract<NoticeAction, { kind: 'quota-paused' }>;

const PROVIDER_NAMES: Record<string, string> = { anthropic: 'Anthropic', 'openai-codex': 'OpenAI Codex' };

function accountName(action: QuotaPaused): string {
  const provider = action.provider ?? '';
  const name = PROVIDER_NAMES[provider] ?? provider;
  const own = !action.route || action.route === 'subscription' || action.route === provider;
  return own ? name : `${name} (${action.route})`;
}

function percent(value: number | null | undefined): string {
  return typeof value === 'number' ? `${Math.round(value * 1000) / 10}%` : '—';
}

/** A quota notice that names its account and window; an older notice keeps the generic line. */
export function quotaNoticeText(action: QuotaPaused, vocab: Vocab, lang: Lang): string | null {
  const window = action.window;
  if (!window || !action.provider) return null;
  const at = window.resetsAt ? clockOrDate(window.resetsAt * 1000, Date.now(), lang) : '—';
  const values = {
    account: accountName(action), window: windowLabel(window, lang), pct: percent(window.utilization),
    threshold: percent(window.threshold), at,
  };
  return fmt(action.reason === 'hard' ? vocab.noticeQuotaPausedHardDetail : vocab.noticeQuotaPausedSoftDetail, values);
}

function buttonStyle(color: string, disabled: boolean): CSSProperties {
  return {
    border: `1px solid ${color}`, borderRadius: 'var(--r-control)', background: 'transparent',
    color, padding: '5px 9px', fontSize: 12, fontWeight: 650,
    cursor: disabled ? 'default' : 'pointer', flex: 'none', alignSelf: 'center', opacity: disabled ? 0.5 : 1,
  };
}

function NoticeButton(props: { label: string; color: string; disabled: boolean; onClick: () => void; data: string }) {
  return (
    <button type="button" className={MENU_FOCUS} data-notice-action={props.data} disabled={props.disabled}
      onClick={props.onClick} style={buttonStyle(props.color, props.disabled)}>
      {props.label}
    </button>
  );
}

/** "Send now" for a session's held work: deliveries on a soft pause, a waiting resume. */
export function SendHeldButton({ sessionId, color, label }: { sessionId: string; color: string; label: string }) {
  const { send } = useQuotaActions();
  const done = send.data?.outcome === 'started';
  return <NoticeButton data="send-held" label={label} color={color} disabled={send.isPending || done}
    onClick={() => send.mutate({ sessionId })} />;
}

function ReleaseButton({ action, color }: { action: QuotaPaused; color: string }) {
  const L = useVocab();
  const { release } = useQuotaActions();
  return <NoticeButton data="release" label={L.noticeQuotaRelease} color={color} disabled={release.isPending || release.isSuccess}
    onClick={() => release.mutate({ provider: action.provider!, route: action.route! })} />;
}

/** A soft pause offers to send the held work on, release the account, or adjust its thresholds. */
export function QuotaNoticeActions(props: { action: QuotaPaused; sessionId?: string; color: string; onAdjust?: () => void }) {
  const L = useVocab();
  // A notice written before notices named their account has nothing to act on.
  if (props.action.reason !== 'soft' || !props.action.provider || !props.action.route) return null;
  return (
    <span style={{ display: 'inline-flex', flexWrap: 'wrap', gap: 6, alignSelf: 'center' }}>
      {props.sessionId ? <SendHeldButton sessionId={props.sessionId} color={props.color} label={L.qgSendNow} /> : null}
      <ReleaseButton action={props.action} color={props.color} />
      {props.onAdjust ? <NoticeButton data="adjust" label={L.qgAdjust} color={props.color} disabled={false} onClick={props.onAdjust} /> : null}
    </span>
  );
}
