import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { TRPCProvider, createTrpcClient } from '@/lib/trpc';
import { readDesktopConfig, isNativeShell } from '@/lib/desktop-config';
import { ToastProvider } from '@/design';
import { LangProvider, LangServerSync } from '@/i18n';
import { ThemeProvider } from '@/theme';
import { LoginFlowProvider } from '@/features/auth/LoginFlowProvider';
import { UiAuthGate } from '@/features/auth/UiAuthGate';
import { TelemetryBridge } from '@/features/telemetry/telemetry-bridge';

// How long the native shell will wait for its injected credentials before giving up and falling
// back to browser mode. The Tauri shell BAKES the credentials into the initialization_script for the
// document the window opened with (desktop/src-tauri/src/webview_scripts.rs `init_script`), so on a
// normal launch the config is already present at first render. Every document loaded after a
// connect or disconnect gets the value a moment later via the async `get_connection_config` refresh.
const CONFIG_WAIT_MS = 2000;
const CONFIG_POLL_MS = 20;

/**
 * Resolve the desktop/mobile shell credentials, tolerating the async IPC refresh path.
 *
 * Reads the (usually baked-in, synchronous) `window.__CORTEX_DESKTOP_CONFIG` immediately. If we are
 * inside a native shell but the config is not yet present (any document after a connect, where it
 * arrives shortly via IPC), it polls briefly until the value shows up or a short deadline passes — then
 * reports `done` so rendering can proceed. In browser / ui-http mode there is nothing to wait for,
 * so it is `done` immediately with no config (same-origin relative-/trpc mode).
 *
 * This removes the old "read the config exactly once at mount" race: the tRPC client is never built
 * from a not-yet-injected config, so the SPA can't end up with a dead client while the shell chrome
 * (e.g. the mobile session list header) still renders.
 */
function useShellConfig(): { config: ReturnType<typeof readDesktopConfig>; done: boolean } {
  const [state, setState] = useState(() => {
    const config = readDesktopConfig();
    // Browser mode has no injected config to await; native shell with a config already present
    // (baked-in, the common case) is likewise done immediately.
    return { config, done: !!config || !isNativeShell() };
  });

  useEffect(() => {
    if (state.done) return;
    let cancelled = false;
    const startedAt = Date.now();
    const timer = setInterval(() => {
      const config = readDesktopConfig();
      if (config) {
        if (!cancelled) setState({ config, done: true });
        clearInterval(timer);
      } else if (Date.now() - startedAt >= CONFIG_WAIT_MS) {
        // Give up waiting — fall back to browser mode (a stale/dead client the user can still
        // recover from via the connect flow), rather than hanging on a blank screen forever.
        if (!cancelled) setState({ config: undefined, done: true });
        clearInterval(timer);
      }
    }, CONFIG_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [state.done]);

  return state;
}

/**
 * App-wide query defaults. Freshness comes from the live stream (events invalidate what changed, and
 * a reconnect — forced after the page was away a while — resyncs and refetches what is on screen),
 * so a window focus need not refetch every mounted query, and a just-fetched result can be reused
 * for 30s by the next mount. One retry keeps a real error from hiding behind ~7s of retries.
 * Queries that set their own options keep them.
 */
export const QUERY_DEFAULTS = {
  staleTime: 30_000,
  refetchOnWindowFocus: false,
  retry: 1,
} as const;

export function Providers({ children }: { children: ReactNode }) {
  const [queryClient] = useState(() => new QueryClient({ defaultOptions: { queries: QUERY_DEFAULTS } }));
  // In desktop / mobile shell mode the Tauri shell injects {serverUrl, token} via
  // window.__CORTEX_DESKTOP_CONFIG (baked into the init script synchronously, with an async IPC
  // refresh as a fallback); useShellConfig picks it up and switches tRPC to absolute-URL +
  // token-bearer mode. Building the client from the resolved config avoids the second-launch race
  // where a code-cached bundle mounted React before the credentials were available.
  const { config, done } = useShellConfig();
  const trpcClient = useMemo(() => createTrpcClient(config), [config]);

  // Native shell still awaiting its injected credentials — hold rendering for the brief window
  // rather than mounting a broken client. Not reached in browser mode (done synchronously).
  if (!done) return null;

  return (
    <QueryClientProvider client={queryClient}>
      <TRPCProvider trpcClient={trpcClient} queryClient={queryClient}>
        <ThemeProvider>
          <ToastProvider>
            <LangProvider>
              {/* Browser mode only: nothing below may talk to the server until this browser is
                  known to pass its auth gate — including LangServerSync, whose query would
                  otherwise be the app's first unauthenticated 401. Inside LangProvider and
                  ThemeProvider so the login screen is themed and speaks the stored language;
                  native shells render straight through. */}
              <UiAuthGate>
                {/* Makes the server's one language knob the source of truth for this SPA's
                    vocabulary; must sit inside both LangProvider and the tRPC/query providers. */}
                <LangServerSync />
                {/* Sends this page's crash and load reports while the server's telemetry is on. */}
                <TelemetryBridge />
                <LoginFlowProvider>{children}</LoginFlowProvider>
              </UiAuthGate>
            </LangProvider>
          </ToastProvider>
        </ThemeProvider>
      </TRPCProvider>
    </QueryClientProvider>
  );
}
