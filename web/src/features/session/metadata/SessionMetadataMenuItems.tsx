import { confirmDialog } from '@/design/dialog-store';
import { MENU_BUTTON_STYLE, MENU_FOCUS } from '@/design/MenuChrome';
import { fmt, useVocab } from '@/i18n';
import { copyText } from '@/lib/clipboard';
import { formatSessionRef } from '@/features/session/composer/session-ref';
import type { SessionMetadataActions } from './useSessionMetadata';

export interface MenuItem { label: string; action: () => void; danger?: boolean; blocked?: boolean; hint?: string }

/** The markdown link that references this conversation from a message, here or on a platform. */
function copyLinkItem(actions: SessionMetadataActions, label: string): MenuItem[] {
  const { sessionId } = actions;
  if (!sessionId) return [];
  return [{ label, action: () => { void copyText(formatSessionRef({ sessionId, title: actions.title })); } }];
}

function useMenuItems(actions: SessionMetadataActions): MenuItem[] {
  const L = useVocab();
  async function confirmDelete() {
    const confirmed = await confirmDialog({
      title: fmt(L.chatDeleteTitle, { title: actions.title }), description: L.chatDeleteBody,
      confirmLabel: L.delete, tone: 'danger',
    });
    if (confirmed) actions.deleteSession();
  }
  return [
    ...copyLinkItem(actions, L.srCopyLink),
    { label: actions.starred ? L.chatUnstar : L.chatStar, action: actions.toggleStar },
    { label: L.rename, action: actions.openRename },
    { label: L.delete, action: () => void confirmDelete(), danger: true,
      blocked: actions.running, hint: actions.running ? L.chatDeleteRunning : undefined },
  ];
}

export function SessionMetadataMenuItems({ actions, onClose, touch = false, leading = [] }: {
  actions: SessionMetadataActions; onClose: () => void; touch?: boolean;
  /** Host-specific actions listed first. */
  leading?: MenuItem[];
}): JSX.Element {
  const items = [...leading, ...useMenuItems(actions)];
  return <>{items.map(({ label, action, danger, blocked, hint }) => {
    const disabled = actions.disabled || !!blocked;
    return <button key={label} type="button" title={hint}
      className={MENU_FOCUS} disabled={disabled}
      onClick={() => { if (!disabled) { onClose(); action(); } }}
      // Block rows: inline-block ones would size the menu to the sum of their labels.
      style={{ ...MENU_BUTTON_STYLE, display: 'block', background: 'transparent', color: danger ? 'var(--proto-danger)' : 'var(--proto-ink)',
        padding: touch ? '11px 14px' : '9px 13px', fontSize: touch ? 13 : 12.5,
        cursor: disabled ? 'default' : 'pointer', opacity: disabled ? 0.45 : 1,
        whiteSpace: 'nowrap', borderBottom: touch ? '1px solid var(--proto-line-2)' : undefined,
      }}>{label}</button>;
  })}</>;
}
