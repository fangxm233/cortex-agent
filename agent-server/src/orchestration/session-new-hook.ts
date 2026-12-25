import type { PlatformAdapter } from '@platform/index.js';
import {
  fireAndForgetPreCloseHook,
  type SessionEngineRequestBuilder,
} from '@domain/sessions/session-hooks.js';
import { conversationEngineRequest } from './conversation-request.js';

/**
 * The request the `!new` pre-close turn starts from: the one the session's own next turn would run
 * under, as compaction builds it. The domain hook only swaps in its isolated pool key, its prompt and
 * its attribution, so the old conversation goes out behind the same system prompt and tools it was
 * cached under.
 */
export const sessionPreCloseRequest: SessionEngineRequestBuilder = (session, backendSessionId) =>
  conversationEngineRequest({
    ids: { sessionId: session.sessionId, backendSessionId, projectId: session.projectId ?? 'general' },
    channel: session.channel,
    session,
    trigger: 'hook:onNew',
  });

/** `!new` and the "New" status button: run the onNew hook on the session's own request shape. */
export function firePreCloseHook(
  channel: string,
  adapter: PlatformAdapter,
  threadAnchorId?: string | null,
): Promise<void> {
  return fireAndForgetPreCloseHook(channel, adapter, threadAnchorId, { engineRequest: sessionPreCloseRequest });
}
