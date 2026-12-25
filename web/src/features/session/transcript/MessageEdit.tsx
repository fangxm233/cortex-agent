import { useEffect, useRef, useState } from 'react';
import { MENU_FOCUS, MENU_SURFACE } from '@/design/MenuChrome';
import { useClipboardFeedback } from '@/design/useClipboardFeedback';
import { fmt, useVocab } from '@/i18n';
import { clockTime } from '@/i18n/time-format';
import { splitSessionRefs, withSessionRefs, type SessionRef } from '@/features/session/composer/session-ref';
import { SessionRefChip } from '@/features/session/composer/SessionRefChip';
import { isImeKey } from '@/lib/ime';

// Message edit + rewind — desktop chrome, 1:1 from scheme.dc.html sec-23 (23a). Pieces used by
// MessageStream: bare hover actions, the in-place bubble edit box (Esc 取消 · ⌘↩ 发送并回退),
// the amber discard note + the「将被回退」dimmed-tail wrapper, the「已编辑」badge with the hover
// original-message card, and the「由编辑重新生成」regen footnote. All logic that computes WHAT is
// discarded lives in transcript-vm (`rewindStats`); these are presentation + local interaction only.

const mono = "'IBM Plex Mono',monospace";

function CopyIcon(): JSX.Element {
  return (
    <svg width="13" height="13" viewBox="0 0 14 14" fill="none" stroke="var(--proto-muted)" strokeWidth="1.4">
      <rect x="4.5" y="4.5" width="8" height="8" rx="1.5" />
      <path d="M2.5 9.5V3.5a1 1 0 0 1 1-1h6" />
    </svg>
  );
}

function EditIcon(): JSX.Element {
  return (
    <svg width="13" height="13" viewBox="0 0 14 14" fill="none" stroke="var(--proto-muted)" strokeWidth="1.4">
      <path d="M2.5 11.5l.6-2.6 6.4-6.4a1.3 1.3 0 0 1 1.8 0l.2.2a1.3 1.3 0 0 1 0 1.8L5.1 10.9z" />
      <path d="M8.6 3.4l2 2" />
    </svg>
  );
}

/** Black tooltip bubble anchored above its parent (needs position:relative on the parent). */
function TipBubble({ text, side = 'center' }: { text: string; side?: 'center' | 'right' }): JSX.Element {
  return (
    <span
      style={{
        position: 'absolute', top: -27,
        ...(side === 'center' ? { left: '50%', transform: 'translateX(-50%)' } : { right: -8 }),
        background: 'var(--proto-ink)', color: 'var(--ink-solid-fg)', fontSize: 11, fontWeight: 600,
        padding: '3px 8px', borderRadius: 'var(--r-chip)', whiteSpace: 'nowrap', zIndex: 3, pointerEvents: 'none',
      }}
    >
      {text}
    </span>
  );
}

const ACTION_BUTTON: React.CSSProperties = {
  position: 'relative', width: 26, height: 26, borderRadius: 'var(--r-chip)', display: 'flex', alignItems: 'center',
  justifyContent: 'center', border: 0, padding: 0, background: 'transparent', cursor: 'pointer',
};

/** Copy flips to a green ✓ + tooltip for 1.5s. */
function CopyButton({ text }: { text: string }): JSX.Element {
  const copy = useVocab();
  const { copiedKey, copy: writeCopy } = useClipboardFeedback<true>(1500);
  const copied = copiedKey === true;
  return (
    <button
      type="button" className={MENU_FOCUS}
      aria-label={copied ? copy.cmCopied : copy.cmCopy}
      title={copied ? undefined : copy.cmCopy}
      onClick={() => { void writeCopy(text, true); }}
      style={{ ...ACTION_BUTTON, background: copied ? 'var(--proto-success-bg)' : 'transparent' }}
    >
      {copied && <TipBubble text={copy.cmCopied} />}
      {copied ? <span style={{ color: 'var(--proto-success)', fontSize: 11, fontWeight: 700 }}>✓</span> : <CopyIcon />}
    </button>
  );
}

/** Greys out while a turn runs, and says why on hover. */
function EditButton({ onEdit, disabled }: { onEdit: () => void; disabled?: boolean }): JSX.Element {
  const copy = useVocab();
  const [hover, setHover] = useState(false);
  return (
    <button
      type="button" className={MENU_FOCUS}
      disabled={disabled}
      aria-label={disabled ? copy.msgEditDisabled : copy.msgEdit}
      title={disabled ? undefined : copy.msgEdit}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onClick={disabled ? undefined : onEdit}
      style={{ ...ACTION_BUTTON, cursor: disabled ? 'default' : 'pointer', opacity: disabled ? 0.5 : 1 }}
    >
      {hover && disabled && <TipBubble text={copy.msgEditDisabled} side="right" />}
      <EditIcon />
    </button>
  );
}

/** Bare message actions: copy, optional edit, and an optional composed action.
 *  Attachment-only rows can hide copy. */
export function MessageActions({ text, onEdit, editDisabled, showCopy = true, extraAction }: {
  text: string;
  /** Present → the edit button renders (user messages only). */
  onEdit?: () => void;
  editDisabled?: boolean;
  showCopy?: boolean;
  extraAction?: React.ReactNode;
}): JSX.Element {
  return (
    <div style={{ position: 'relative', display: 'flex', alignItems: 'center', gap: 2, height: 26, flex: 'none' }}>
      {showCopy && <CopyButton text={text} />}
      {onEdit && <EditButton onEdit={onEdit} disabled={editDisabled} />}
      {extraAction}
    </div>
  );
}

/**
 * In-place bubble edit box (23a middle column): the user bubble becomes an accent-ringed editor
 * with an Esc/⌘↩ hint + 取消 / 发送并回退 footer. `busy` disables the send while the mutation runs.
 */
export function EditBox({ initialText, onCancel, onSubmit, busy }: {
  initialText: string;
  onCancel: () => void;
  onSubmit: (text: string) => void;
  busy: boolean;
}): JSX.Element {
  const copy = useVocab();
  // The conversations the message references are edited as chips, not as link lines.
  const [initial] = useState(() => splitSessionRefs(initialText));
  const [text, setText] = useState(initial.body);
  const [refs, setRefs] = useState<SessionRef[]>(initial.refs);
  const taRef = useRef<HTMLTextAreaElement>(null);

  // Autofocus with the caret at the end; auto-grow to fit content.
  useEffect(() => {
    const ta = taRef.current;
    if (!ta) return;
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
    ta.style.height = 'auto';
    ta.style.height = `${ta.scrollHeight}px`;
  }, []);

  const canSend = (text.trim().length > 0 || refs.length > 0) && !busy;
  const submit = (): void => { if (canSend) onSubmit(refs.length > 0 ? withSessionRefs(refs, text.trim()) : text); };

  return (
    <div
      style={{
        alignSelf: 'flex-end', width: '94%', boxSizing: 'border-box',
        border: '1.5px solid var(--proto-accent)', borderRadius: 'var(--r-card) var(--r-card) var(--r-chip) var(--r-card)',
        background: 'var(--material-card-bg)', boxShadow: 'var(--focus-ring-accent), var(--material-card-shadow)',
        padding: '11px 14px 9px',
      }}
    >
      {refs.length > 0 && (
        <div data-edit-refs="" style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 9 }}>
          {refs.map((ref) => (
            <SessionRefChip key={ref.sessionId} title={ref.title}
              onRemove={() => setRefs((prev) => prev.filter((item) => item.sessionId !== ref.sessionId))} />
          ))}
        </div>
      )}
      <textarea
        ref={taRef}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          e.target.style.height = 'auto';
          e.target.style.height = `${e.target.scrollHeight}px`;
        }}
        onKeyDown={(e) => {
          if (isImeKey(e)) return;
          if (e.key === 'Escape') { e.preventDefault(); onCancel(); }
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); submit(); }
        }}
        rows={1}
        style={{
          width: '100%', border: 'none', outline: 'none', resize: 'none', background: 'var(--material-inset-bg)',
          fontSize: 13.5, lineHeight: 1.55, color: 'var(--proto-ink)', fontFamily: 'inherit',
          padding: 0, margin: 0, display: 'block', overflow: 'hidden', boxSizing: 'border-box',
        }}
      />
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 10, paddingTop: 9, borderTop: '1px solid var(--proto-line-2)' }}>
        <span style={{ font: `400 11px ${mono}`, color: 'var(--proto-muted)' }}>{copy.msgEscHint}</span>
        <button
          type="button" className={MENU_FOCUS}
          role="button"
          onClick={onCancel}
          style={{ background: 'var(--material-control-bg)', boxShadow: 'var(--material-control-shadow)', marginLeft: 'auto', fontSize: 12, fontWeight: 600, color: 'var(--proto-muted)', border: '1px solid var(--proto-line-3)', borderRadius: 'var(--r-control)', padding: '5px 12px', cursor: 'pointer' }}
        >
          {copy.cancel}
        </button>
        <button
          type="button" className={MENU_FOCUS} disabled={!canSend}
          role="button"
          onClick={submit}
          style={{ border: 0, fontSize: 12, fontWeight: 600, color: 'var(--ink-solid-fg)', background: 'var(--proto-ink)', borderRadius: 'var(--r-control)', padding: '6px 13px', cursor: canSend ? 'pointer' : 'default', opacity: canSend ? 1 : 0.5 }}
        >
          {copy.msgSendRewind}
        </button>
      </div>
    </div>
  );
}

/** Amber discard note under the edit box (23a): 发送后回退其后 N 条回复 · M 次工具调用作废. */
export function RewindNote({ replies, toolCalls }: { replies: number; toolCalls: number }): JSX.Element {
  const copy = useVocab();
  return (
    <div style={{ alignSelf: 'flex-end', display: 'flex', alignItems: 'center', gap: 6, font: `500 11px ${mono}`, color: 'var(--proto-amber-text)' }}>
      <span style={{ width: 6, height: 6, borderRadius: '50%', background: 'var(--proto-amber)', flex: 'none' }} />
      {fmt(copy.msgRewindNote, {
        replies: fmt(replies === 1 ? copy.msgReplyOne : copy.msgReplyMany, { n: replies }),
        tools: fmt(toolCalls === 1 ? copy.msgToolCallOne : copy.msgToolCallMany, { n: toolCalls }),
      })}
    </div>
  );
}

/** Dimmed to-be-rewound tail (23a right of the edit box): a「将被回退」badge over the 35%-opacity
 *  block of every row after the one being edited. */
export function RewindTail({ children }: { children: React.ReactNode }): JSX.Element {
  const copy = useVocab();
  return (
    <div style={{ position: 'relative', marginTop: 6 }}>
      <span style={{ position: 'absolute', top: -4, right: 0, font: `600 11px ${mono}`, color: 'var(--proto-amber-fg)', background: 'var(--pill-waiting-bg)', padding: '2px 7px', borderRadius: 'var(--r-chip)', zIndex: 1 }}>
        {copy.msgWillRewind}
      </span>
      <div style={{ opacity: 0.35, display: 'flex', flexDirection: 'column', gap: 16, paddingTop: 14, pointerEvents: 'none' }}>
        {children}
      </div>
    </div>
  );
}

function timeHHMM(ts: string | undefined): string | null {
  if (!ts) return null;
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return null;
  return clockTime(d);
}

/**
 * 「已编辑」badge under an edited user bubble (23a right column) — hover raises the original-message
 * card (原消息 · HH:MM + original text).
 */
export function EditedBadge({ edited, ts }: {
  edited: { originalText: string; originalTs: string };
  /** The edited (current) message's ts — stamps 已编辑 · HH:MM. */
  ts?: string;
}): JSX.Element {
  const copy = useVocab();
  const [hover, setHover] = useState(false);
  const editedAt = timeHHMM(ts);
  const originalAt = timeHHMM(edited.originalTs);
  return (
    <div
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onFocus={() => setHover(true)}
      onBlur={() => setHover(false)}
      tabIndex={0}
      className={MENU_FOCUS}
      style={{ position: 'relative', alignSelf: 'flex-end', font: `400 11px ${mono}`, color: 'var(--proto-muted)', cursor: 'default' }}
    >
      {hover && (
        <div
          style={{
            position: 'absolute', bottom: '100%', right: 0, marginBottom: 5, minWidth: 180, maxWidth: 420,
            ...MENU_SURFACE, border: '1px solid var(--proto-line)', borderRadius: 'var(--r-card)',
            padding: '9px 12px', boxSizing: 'border-box', zIndex: 3,
          }}
        >
          <div style={{ font: `600 11px ${mono}`, color: 'var(--proto-muted)', letterSpacing: '.05em', paddingBottom: 4 }}>
            {copy.msgOriginal}{originalAt ? ` · ${originalAt}` : ''}
          </div>
          <div style={{ fontSize: 12, lineHeight: 1.5, color: 'var(--proto-muted)', whiteSpace: 'pre-wrap', overflowWrap: 'break-word' }}>
            {edited.originalText}
          </div>
        </div>
      )}
      <span style={{ borderBottom: '1px dotted var(--proto-muted)' }}>{copy.msgEdited}</span>
      {editedAt && <span> · {editedAt}</span>}
    </div>
  );
}

/** 「由编辑重新生成」footnote atop the first regenerated reply after an edited message. */
export function RegenNote(): JSX.Element {
  const copy = useVocab();
  return (
    <div style={{ font: `400 11px ${mono}`, color: 'var(--proto-muted)', display: 'flex', alignItems: 'center', gap: 5 }}>
      <span style={{ width: 5, height: 5, borderRadius: '50%', background: 'var(--proto-line-3)', flex: 'none' }} />
      {copy.msgRegenNote}
    </div>
  );
}
