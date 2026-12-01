import type { CSSProperties } from 'react';
import { MENU_FOCUS } from '@/design/MenuChrome';
import type { AuthNoticeAction, ChatNoticeLevel, NoticeAction } from '@cortex-agent/ui-contract';
import { useOptionalLoginFlow } from '@/features/auth/LoginFlowProvider';
import { fmt, useLangOptional, useVocab, useVocabOptional, type Lang, type Vocab } from '@/i18n';
import { QuotaNoticeActions, SendHeldButton, quotaNoticeText } from './QuotaNoticeActions';
import { ClaudeUpdateNoticeButton } from '@/features/claude-code-update/ClaudeUpdateNoticeButton';

export interface NoticeTone {
  bg: string;
  border: string;
  fg: string;
  icon: string;
}

const TONES: Record<ChatNoticeLevel, NoticeTone> = {
  info: {
    bg: 'var(--proto-accent-bg)',
    border: 'var(--proto-accent-border)',
    fg: 'var(--proto-accent)',
    icon: 'i',
  },
  warning: {
    bg: 'var(--proto-amber-bg)',
    border: 'var(--proto-amber-border)',
    fg: 'var(--proto-amber-fg)',
    icon: '!',
  },
  error: {
    bg: 'var(--proto-danger-bg)',
    border: 'var(--proto-danger)',
    fg: 'var(--proto-danger)',
    icon: '×',
  },
};

/** Shared level→token accessor — interaction cards reuse the exact notice tones. */
export function noticeTone(level: ChatNoticeLevel): NoticeTone {
  return TONES[level];
}

export interface ChatNoticeProps {
  level: ChatNoticeLevel;
  text: string;
  authAction?: AuthNoticeAction;
  /** A control the notice itself offers, persisted with the message. */
  noticeAction?: NoticeAction;
  onNoticeAction?: (action: NoticeAction) => void;
  /** Set once the action has been taken — the control stays visible but inert. */
  noticeActionDone?: boolean;
  /** The session the notice belongs to: quota notices act on its held work. */
  sessionId?: string;
  /** Opens the usage settings; absent where there is none. */
  onAdjustQuota?: () => void;
}

function actionButtonStyle(color: string, disabled: boolean): CSSProperties {
  return {
    border: `1px solid ${color}`, borderRadius: 'var(--r-control)', background: 'transparent',
    color, padding: '5px 9px', fontSize: 12, fontWeight: 650,
    cursor: disabled ? 'default' : 'pointer', flex: 'none', alignSelf: 'center',
    opacity: disabled ? 0.5 : 1,
  };
}

interface NoticeActionProps {
  action: NoticeAction;
  tone: NoticeTone;
  done: boolean;
  onAction?: (action: NoticeAction) => void;
  sessionId?: string;
  onAdjustQuota?: () => void;
}

function CancelResumeButtons({ action, tone, done, onAction, sessionId }: NoticeActionProps) {
  const L = useVocab();
  return (
    <span style={{ display: 'inline-flex', flexWrap: 'wrap', gap: 6, alignSelf: 'center' }}>
      {sessionId && !done ? <SendHeldButton sessionId={sessionId} color={tone.fg} label={L.noticeResumeNow} /> : null}
      {onAction ? (
        <button
          type="button" className={MENU_FOCUS} data-notice-action={action.kind} disabled={done}
          onClick={() => onAction(action)}
          style={actionButtonStyle(tone.fg, done)}
        >
          {done ? L.noticeCancelResumeDone : L.noticeCancelResume}
        </button>
      ) : null}
    </span>
  );
}

function NoticeActionButton(props: NoticeActionProps) {
  const { action, tone } = props;
  if (action.kind === 'update-claude-code') {
    return <ClaudeUpdateNoticeButton required={action.required} style={(disabled) => actionButtonStyle(tone.fg, disabled)} />;
  }
  if (action.kind === 'quota-paused') {
    return <QuotaNoticeActions action={action} sessionId={props.sessionId} color={tone.fg} onAdjust={props.onAdjustQuota} />;
  }
  return action.kind === 'cancel-resume' ? <CancelResumeButtons {...props} /> : null;
}

function AuthActionButton({ action }: { action: AuthNoticeAction }) {
  const L = useVocab();
  const loginFlow = useOptionalLoginFlow();
  if (!loginFlow) return null;
  return (
    <button
      type="button" className={MENU_FOCUS} data-auth-notice-action onClick={() => loginFlow.openLogin(action)}
      style={actionButtonStyle(TONES.error.fg, false)}
    >
      {L.authLoginAgain}
    </button>
  );
}

function localizedNoticeText(text: string, action: NoticeAction | undefined, vocab: Vocab, lang: Lang): string {
  switch (action?.kind) {
    case 'cancel-resume': return vocab.noticeRateLimitAutoResume;
    case 'quota-paused': return quotaNoticeText(action, vocab, lang)
      ?? (action.reason === 'hard' ? vocab.noticeQuotaPausedHard : vocab.noticeQuotaPausedSoft);
    case 'delivery-uncertain': return fmt(vocab.noticeDeliveryUncertain, { batchId: action.batchId });
    default: return text;
  }
}

export function ChatNotice({
  level, text, authAction,
  noticeAction, onNoticeAction, noticeActionDone = false, sessionId, onAdjustQuota,
}: ChatNoticeProps): JSX.Element {
  const tone = TONES[level];
  const localizedText = localizedNoticeText(text, noticeAction, useVocabOptional(), useLangOptional());
  const style: CSSProperties = {
    display: 'flex', alignItems: 'flex-start', gap: 9, width: '100%',
    margin: '0 auto', padding: '9px 12px', boxSizing: 'border-box', borderRadius: 'var(--r-card)',
    border: `1px solid ${tone.border}`, background: tone.bg, color: tone.fg,
    fontSize: 12.5, lineHeight: 1.55, overflowWrap: 'anywhere',
  };
  return (
    <div data-chat-notice={level} role={level === 'info' ? 'status' : 'alert'} style={style}>
      <span
        aria-hidden="true"
        style={{
          width: 17, height: 17, borderRadius: '50%', border: `1px solid ${tone.fg}`,
          display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
          flex: 'none', marginTop: 1, font: "700 10px 'IBM Plex Mono',monospace",
        }}
      >
        {tone.icon}
      </span>
      {/* The controls sit beside the text while both fit and drop below it on a narrow screen. */}
      <span style={{ flex: 1, minWidth: 0, display: 'flex', flexWrap: 'wrap', alignItems: 'center', columnGap: 9, rowGap: 7 }}>
        <span style={{ flex: '1 1 240px', minWidth: 0 }}>{localizedText}</span>
        {authAction ? (
          <AuthActionButton action={authAction} />
        ) : null}
        {noticeAction ? (
          <NoticeActionButton
            action={noticeAction} tone={tone} done={noticeActionDone} onAction={onNoticeAction}
            sessionId={sessionId} onAdjustQuota={onAdjustQuota}
          />
        ) : null}
      </span>
    </div>
  );
}
