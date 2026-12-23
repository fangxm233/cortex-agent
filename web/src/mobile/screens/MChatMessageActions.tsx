import { useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { messageTimeLabel, type ChatRow } from '@/features/session/transcript/transcript-vm';
import { useVocabOptional } from '@/i18n';
import { MC } from '@/mobile/ui/kit';
import { msgMenuGroupTop, msgMenuSafeTop, MSG_MENU_SAFE_BOTTOM } from './m-chat-vm';
import type { MEditMode, MMsgMenu } from './MChatView.types';
import { HEADER_BOTTOM_VAR } from './useHeaderClearance';
import { useClipboardFeedback } from '@/design/useClipboardFeedback';
import { useBackDismiss } from '@/design/use-back-dismiss';

export function longPressHandlers(fire: (anchorTop: number) => void): {
  onTouchStart: (event: React.TouchEvent<HTMLDivElement>) => void;
  onTouchEnd: () => void;
  onTouchMove: () => void;
  onContextMenu: (event: React.MouseEvent<HTMLDivElement>) => void;
} {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const topOf = (element: { getBoundingClientRect: () => { top: number } }): number => element.getBoundingClientRect().top;
  const clear = (): void => { if (timer) clearTimeout(timer); };
  return {
    onTouchStart: (event) => { const element = event.currentTarget; timer = setTimeout(() => fire(topOf(element)), 450); },
    onTouchEnd: clear,
    onTouchMove: clear,
    onContextMenu: (event) => { event.preventDefault(); fire(topOf(event.currentTarget)); },
  };
}

export function AssistantCopyButton({ text }: { text: string }): JSX.Element {
  const { cmCopy: label, cmCopied: copiedLabel } = useVocabOptional();
  const { copiedKey, copy: writeCopy } = useClipboardFeedback<true>();
  const copied = copiedKey === true;
  const copy = (): void => { void writeCopy(text, true); };
  return (
    <button type="button" data-assistant-turn-copy="true" aria-label={copied ? copiedLabel : label} title={copied ? copiedLabel : label} onClick={copy} style={{ width: 28, height: 26, padding: 0, border: 0, background: 'transparent', color: copied ? 'var(--proto-success)' : MC.muted, display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer' }}>
      {copied ? '✓' : <svg width="15" height="15" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.4"><rect x="4.5" y="4.5" width="8" height="8" rx="1.5" /><path d="M2.5 9.5V3.5a1 1 0 0 1 1-1h6" /></svg>}
    </button>
  );
}

export function AssistantTurnCopyAction({ text }: { text?: string }): JSX.Element | null {
  if (!text) return null;
  return (
    <div style={{ height: 26, marginTop: 4, display: 'flex', alignItems: 'center' }}>
      <AssistantCopyButton text={text} />
    </div>
  );
}

function MsgMenuIcon({ kind }: { kind: 'copy' | 'edit' }): JSX.Element {
  return (
    <svg width="15" height="15" viewBox="0 0 14 14" fill="none" stroke={MC.muted} strokeWidth="1.4" style={{ marginLeft: 'auto' }}>
      {kind === 'copy'
        ? <><rect x="4.5" y="4.5" width="8" height="8" rx="1.5" /><path d="M2.5 9.5V3.5a1 1 0 0 1 1-1h6" /></>
        : <><path d="M2.5 11.5l.6-2.6 6.4-6.4a1.3 1.3 0 0 1 1.8 0l.2.2a1.3 1.3 0 0 1 0 1.8L5.1 10.9z" /><path d="M8.6 3.4l2 2" /></>}
    </svg>
  );
}

function MsgMenuItem({ label, icon, onTap, onClose, disabled, divided }: {
  label: string;
  icon: 'copy' | 'edit';
  onTap?: () => void;
  onClose: () => void;
  disabled?: boolean;
  divided?: boolean;
}): JSX.Element {
  const tap = disabled ? undefined : (): void => { onTap?.(); onClose(); };
  return (
    <div role="button" onClick={tap} style={{ display: 'flex', alignItems: 'center', height: 46, padding: '0 15px', fontSize: 14.5, color: MC.ink, opacity: disabled ? 0.35 : 1, cursor: disabled ? 'default' : 'pointer', borderTop: divided ? `1px solid ${MC.divider}` : undefined }}>
      {label}<MsgMenuIcon kind={icon} />
    </div>
  );
}

function HeldBubbleCopy({ isUser, text }: { isUser: boolean; text: string }): JSX.Element {
  const shared = { flex: '0 1 auto', minHeight: 0, overflow: 'hidden', padding: '9px 13px', fontSize: 13.5, boxShadow: 'var(--shadow-context-menu)', whiteSpace: 'pre-wrap', overflowWrap: 'break-word' } as const;
  if (isUser) {
    return <div style={{ ...shared, maxWidth: '84%', background: 'var(--glass-2)', border: '1px solid var(--proto-line)', color: MC.ink, borderRadius: '18px 18px 6px 18px', lineHeight: 1.5 }}>{text}</div>;
  }
  return <div style={{ ...shared, maxWidth: '88%', background: 'var(--proto-card)', color: MC.body, borderRadius: 'var(--r-card)', lineHeight: 1.6 }}>{text}</div>;
}

/** The floating header stack's bottom edge (team row included), as the chat screen measured and
 *  published it (useHeaderClearance). Read off this overlay, so it is this screen's own value even
 *  while another chat screen animates out. The overlay spans the body region, whose top is the
 *  screen's top — the frame the value is measured in. */
function headerStackBottom(overlay: HTMLElement): number | undefined {
  const value = parseFloat(getComputedStyle(overlay).getPropertyValue(HEADER_BOTTOM_VAR));
  return Number.isFinite(value) ? value : undefined;
}

function useMsgMenuTop(anchorTop: number | null | undefined): {
  overlayRef: React.RefObject<HTMLDivElement>;
  groupRef: React.RefObject<HTMLDivElement>;
  top: number | null;
  safeTop: number;
} {
  const overlayRef = useRef<HTMLDivElement>(null);
  const groupRef = useRef<HTMLDivElement>(null);
  const [top, setTop] = useState<number | null>(null);
  const [safeTop, setSafeTop] = useState(msgMenuSafeTop());
  useLayoutEffect(() => {
    const overlay = overlayRef.current;
    const group = groupRef.current;
    if (!overlay || !group) return;
    const box = overlay.getBoundingClientRect();
    const bottom = headerStackBottom(overlay);
    const headerClearance = bottom == null ? undefined : bottom + 8;
    setSafeTop(msgMenuSafeTop(headerClearance));
    setTop(msgMenuGroupTop({ anchorTop: anchorTop ?? null, overlayTop: box.top, overlayHeight: box.height, groupHeight: group.getBoundingClientRect().height, safeTop: headerClearance }));
  }, [anchorTop]);
  return { overlayRef, groupRef, top, safeTop };
}

function MessageMenuCard({ menu }: { menu: MMsgMenu }): JSX.Element {
  const copy = useVocabOptional();
  return (
    <div onClick={(event) => event.stopPropagation()} style={{ flex: 'none', width: 196, background: 'var(--material-overlay-bg)', border: `1px solid ${MC.cardBorder}`, borderRadius: 'var(--r-card)', boxShadow: 'var(--material-overlay-shadow)', overflow: 'hidden' }}>
      <MsgMenuItem label={copy.cmCopy} icon="copy" onTap={menu.onCopy} onClose={menu.onClose} />
      {menu.onEdit && <MsgMenuItem label={copy.msgEdit} icon="edit" onTap={menu.onEdit} onClose={menu.onClose} disabled={menu.editDisabled} divided />}
    </div>
  );
}

function ActionGroup({ row, menu, groupRef, top, safeTop }: {
  row: ChatRow;
  menu: MMsgMenu;
  groupRef: React.RefObject<HTMLDivElement>;
  top: number | null;
  safeTop: number;
}): JSX.Element {
  const isUser = row.kind === 'user';
  const text = row.kind === 'user' || row.kind === 'assistant' ? row.text : '';
  const timeLabel = messageTimeLabel(row.kind === 'user' ? row.ts : undefined);
  const style: CSSProperties = { position: 'absolute', left: 14, right: 14, top: top ?? safeTop, maxHeight: `calc(100% - ${safeTop + MSG_MENU_SAFE_BOTTOM}px)`, visibility: top == null ? 'hidden' : 'visible', display: 'flex', flexDirection: 'column', alignItems: isUser ? 'flex-end' : 'flex-start', gap: 9, WebkitUserSelect: 'none', userSelect: 'none', WebkitTouchCallout: 'none' };
  return (
    <div ref={groupRef} data-msg-menu-group="true" style={style}>
      <HeldBubbleCopy isUser={isUser} text={text} />
      {timeLabel && <div style={{ flex: 'none', fontSize: 12, fontVariantNumeric: 'tabular-nums', color: 'var(--media-overlay-fg)', background: 'var(--media-timestamp-bg)', padding: '3px 8px', borderRadius: 6 }}>{timeLabel}</div>}
      <MessageMenuCard menu={menu} />
    </div>
  );
}

export function MsgActionMenu({ row, menu }: { row: ChatRow; menu: MMsgMenu }): JSX.Element {
  const { overlayRef, groupRef, top, safeTop } = useMsgMenuTop(menu.anchorTop);
  return (
    <div ref={overlayRef} onClick={menu.onClose} style={{ position: 'absolute', inset: 0, zIndex: 8, background: 'var(--overlay-scrim-interaction)', backdropFilter: 'var(--material-scrim-filter)', WebkitBackdropFilter: 'var(--material-scrim-filter)', overflow: 'hidden' }}>
      <ActionGroup row={row} menu={menu} groupRef={groupRef} top={top} safeTop={safeTop} />
    </div>
  );
}

export function EditBar({ onCancel }: { onCancel: () => void }): JSX.Element {
  const { chatCancelEdit: cancelLabel, chatEditBarTitle: title } = useVocabOptional();
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, background: 'var(--material-inset-bg)', border: '1px solid var(--proto-accent-border)', borderRadius: 'var(--r-control)', padding: '8px 8px 8px 12px', marginBottom: 7 }}>
      <span style={{ width: 6, height: 6, borderRadius: '50%', background: MC.run, flex: 'none' }} />
      <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--proto-accent-strong)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{title}</span>
      <div role="button" aria-label={cancelLabel} onClick={onCancel} style={{ marginLeft: 'auto', width: 26, height: 26, borderRadius: 'var(--r-chip)', background: 'var(--material-control-bg)', boxShadow: 'var(--material-control-shadow)', border: '1px solid var(--proto-accent-border)', display: 'flex', alignItems: 'center', justifyContent: 'center', color: MC.run, fontSize: 12, flex: 'none', cursor: 'pointer' }}>×</div>
    </div>
  );
}

/** Android back (and browser back) closes the long-press menu, then cancels a message edit, before
 *  it leaves the chat. Mounted while either is up. A back press that closes the menu over an edit
 *  re-arms the guard for the edit, so the next press cancels it. */
export function MessageBackDismiss({ menu, editing }: { menu: MMsgMenu | null; editing: MEditMode | null }): null {
  const [presses, setPresses] = useState(0);
  useBackDismiss(() => {
    if (menu) menu.onClose();
    else editing?.onCancel();
    setPresses((n) => n + 1);
  }, presses);
  return null;
}
