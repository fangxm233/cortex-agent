// A Cortex conversation referenced from message text: `[title](cortex://session/<sessionId>)`. Only
// this exact form names a conversation; any other `cortex:` URL stays an unsafe link.

export const SESSION_LINK_PREFIX = 'cortex://session/';

const SESSION_ID = '[A-Za-z0-9][A-Za-z0-9_-]{0,127}';
const HREF = new RegExp(`^cortex://session/(${SESSION_ID})$`);

/** The session id a link target names, or null when it is not exactly a session link. */
export function sessionIdFromHref(href: string): string | null {
  return HREF.exec(href)?.[1] ?? null;
}

export function sessionLinkHref(sessionId: string): string {
  return `${SESSION_LINK_PREFIX}${sessionId}`;
}
