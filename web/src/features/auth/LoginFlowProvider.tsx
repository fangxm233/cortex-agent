import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { EndpointDialog } from './EndpointDialog';
import { LoginFlowModal, type LoginFlowTarget } from './LoginFlowModal';

interface LoginFlowContextValue {
  openLogin: (target: LoginFlowTarget) => void;
  /** Edit where a PI provider's traffic goes, without signing in again. */
  openEndpoint: (provider: string) => void;
}

const LoginFlowContext = createContext<LoginFlowContextValue | null>(null);

/**
 * One login dialog for the whole app. It opens on the nested modal layer, so a login started from
 * Settings stacks above it and the user lands back in Accounts when it closes.
 */
export function LoginFlowProvider({ children }: { children: ReactNode }) {
  const [request, setRequest] = useState<{ target: LoginFlowTarget; open: boolean } | null>(null);
  const openLogin = useCallback((target: LoginFlowTarget) => setRequest({ target: { ...target }, open: true }), []);
  const closeLogin = useCallback(() => setRequest(current => (current ? { ...current, open: false } : null)), []);
  const [endpoint, setEndpoint] = useState<{ provider: string; open: boolean } | null>(null);
  const openEndpoint = useCallback((provider: string) => setEndpoint({ provider, open: true }), []);
  const closeEndpoint = useCallback(() => setEndpoint(current => (current ? { ...current, open: false } : null)), []);
  const value = useMemo(() => ({ openLogin, openEndpoint }), [openLogin, openEndpoint]);
  return (
    <LoginFlowContext.Provider value={value}>
      {children}
      <LoginFlowModal open={request?.open ?? false} onClose={closeLogin} target={request?.target ?? null} />
      {endpoint ? <EndpointDialog open={endpoint.open} provider={endpoint.provider} onClose={closeEndpoint} /> : null}
    </LoginFlowContext.Provider>
  );
}

export function useOptionalLoginFlow(): LoginFlowContextValue | null {
  return useContext(LoginFlowContext);
}

export function useLoginFlow(): LoginFlowContextValue {
  const value = useOptionalLoginFlow();
  if (!value) throw new Error('useLoginFlow must be used within LoginFlowProvider');
  return value;
}
