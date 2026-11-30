import { useEffect, useState } from 'react';
import { useTRPCClient } from '@/lib/trpc';

/** A user row's DEBUG prompt: not in the transcript, fetched the first time it is `open`. Undefined
 *  until it arrives. */
export function usePromptDebug(sessionId: string | undefined, promptRef: string, open: boolean): string | undefined {
  const client = useTRPCClient();
  const key = `${sessionId ?? ''}|${promptRef}`;
  const [loaded, setLoaded] = useState<{ key: string; agentMessage: string } | null>(null);
  const agentMessage = loaded?.key === key ? loaded.agentMessage : undefined;
  useEffect(() => {
    if (!open || !sessionId || agentMessage !== undefined) return;
    let live = true;
    void client.sessions.debugDetails.query({ sessionId, ref: promptRef }).then((details) => {
      if (live && details?.agentMessage !== undefined) setLoaded({ key, agentMessage: details.agentMessage });
    }).catch(() => {});
    return () => { live = false; };
  }, [open, sessionId, promptRef, key, agentMessage, client]);
  return agentMessage;
}
