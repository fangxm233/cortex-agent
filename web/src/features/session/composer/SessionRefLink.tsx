import { createContext, useContext, type ReactNode } from 'react';
import { ChatSessionLinkContext, type ChatSessionLinkProps } from '@/design/ChatSessionLink';
import { SessionRefChip } from './SessionRefChip';
import { useSessionRefTarget } from './useSessionRefTarget';
import { useOpenReferencedSession } from './useOpenReferencedSession';

/** Opens a referenced conversation in the current chrome (the workbench, or the phone's chat). */
const SessionRefOpenContext = createContext<((sessionId: string) => void) | null>(null);

/** A referenced conversation in a sent message or a reply: a chip that opens it, muted once the
 *  conversation is deleted. */
export function SessionRefLink({ sessionId, title }: ChatSessionLinkProps): JSX.Element {
  const open = useContext(SessionRefOpenContext);
  const { deleted } = useSessionRefTarget(sessionId);
  return <SessionRefChip size="inline" title={title} deleted={deleted} onOpen={open ? () => open(sessionId) : undefined} />;
}

/** Referenced conversations in the transcript below show as chips that open with `onOpen`. */
export function SessionRefProvider({ onOpen, children }: { onOpen: (sessionId: string) => void; children: ReactNode }): JSX.Element {
  return (
    <SessionRefOpenContext.Provider value={onOpen}>
      <ChatSessionLinkContext.Provider value={SessionRefLink}>{children}</ChatSessionLinkContext.Provider>
    </SessionRefOpenContext.Provider>
  );
}

/** Desktop: referenced conversations anywhere in the workbench open there, as a rail row does. */
export function DesktopSessionRefProvider({ children }: { children: ReactNode }): JSX.Element {
  return <SessionRefProvider onOpen={useOpenReferencedSession()}>{children}</SessionRefProvider>;
}
