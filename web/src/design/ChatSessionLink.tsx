import { createContext, useContext, type ComponentType } from 'react';

export interface ChatSessionLinkProps {
  sessionId: string;
  title: string;
}

/** How the host shows a conversation referenced in chat text (a chip that opens it). Without a
 *  host it reads as its title. */
export const ChatSessionLinkContext = createContext<ComponentType<ChatSessionLinkProps> | null>(null);

export function ChatSessionLink({ sessionId, title }: ChatSessionLinkProps): JSX.Element {
  const Link = useContext(ChatSessionLinkContext);
  return Link ? <Link sessionId={sessionId} title={title} /> : <>{title}</>;
}
