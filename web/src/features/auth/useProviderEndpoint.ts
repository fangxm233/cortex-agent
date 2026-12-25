import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { PiProviderEndpoint } from '@cortex-agent/ui-contract';
import { useVocab } from '@/i18n';
import { useTRPC, useTRPCClient } from '@/lib/trpc';
import {
  canSaveEndpoint,
  currentEndpointUrl,
  endpointError,
  endpointWrite,
  isDefaultEndpoint,
  type EndpointError,
} from './endpoint-vm';

export interface EndpointForm {
  /** Null until the provider's endpoint has loaded. */
  endpoint: PiProviderEndpoint | null;
  /** The provider's own display name — never an account's: the endpoint is the provider's. */
  providerLabel: string;
  value: string;
  setValue: (value: string) => void;
  /** Put PI's own URL back in the field; saved with the next save. */
  reset: () => void;
  /** The field holds something other than PI's own URL, and PI has one. */
  canReset: boolean;
  /** Shown once the field has been edited. */
  error: EndpointError | undefined;
  /** The field holds a change to save. */
  dirty: boolean;
  /** Nothing to save, or a change that is a valid URL. */
  valid: boolean;
  saving: boolean;
  saveError: string | null;
  /** Stores the change, if any. False when it could not be saved; the reason is in `saveError`. */
  save: () => Promise<boolean>;
}

function errorText(reason: unknown, fallback: string): string {
  const message = reason instanceof Error ? reason.message : String(reason);
  return message ? `${fallback}: ${message}` : fallback;
}

/**
 * The endpoint field of one PI provider: its stored endpoint, the edited value, and the save. A
 * change is a `pi-override` connection, written and removed through the connections editor, so it
 * is the same record Settings → Connections shows.
 */
export function useEndpointForm(provider: string | null, enabled: boolean): EndpointForm {
  const L = useVocab();
  const trpc = useTRPC();
  const client = useTRPCClient();
  const queryClient = useQueryClient();
  const active = enabled && !!provider;
  const query = useQuery(trpc.connections.endpoint.queryOptions({ provider: provider ?? '' }, { enabled: active }));
  const status = useQuery({ ...trpc.auth.status.queryOptions({}), enabled: active });
  const providerLabel = status.data?.accounts.find(row => (
    row.backend === 'pi' && row.provider === provider && !row.connection
  ))?.label ?? provider ?? '';
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  // A new dialog, or another provider, starts from what is stored.
  useEffect(() => { setDraft(null); setSaveError(null); }, [provider, active]);

  const endpoint = active ? query.data ?? null : null;
  const value = draft ?? (endpoint ? currentEndpointUrl(endpoint) : '');
  const write = endpoint ? endpointWrite(value, endpoint) : { kind: 'none' as const };

  const refresh = () => {
    void queryClient.invalidateQueries(trpc.connections.endpoint.queryFilter({ provider: provider ?? '' }));
    void queryClient.invalidateQueries(trpc.connections.list.queryFilter({}));
    void queryClient.invalidateQueries(trpc.auth.status.queryFilter({}));
    void queryClient.invalidateQueries(trpc.models.catalog.queryFilter({}));
  };

  const save = async (): Promise<boolean> => {
    if (!endpoint || !provider || write.kind === 'none') return true;
    if (!canSaveEndpoint(value, endpoint)) return false;
    setSaving(true); setSaveError(null);
    try {
      if (write.kind === 'remove') await client.connections.remove.mutate({ backend: 'pi', id: provider });
      else await client.connections.upsert.mutate({ kind: 'pi-override', provider, baseUrl: write.baseUrl });
      refresh();
      return true;
    } catch (reason) {
      setSaveError(errorText(reason, L.endpointSaveFailed));
      return false;
    } finally {
      setSaving(false);
    }
  };

  return {
    endpoint,
    providerLabel,
    value,
    setValue: next => { setDraft(next); setSaveError(null); },
    reset: () => { if (endpoint?.defaultBaseUrl) { setDraft(endpoint.defaultBaseUrl); setSaveError(null); } },
    canReset: !!endpoint?.defaultBaseUrl && !isDefaultEndpoint(value, endpoint),
    error: draft !== null && write.kind === 'set' ? endpointError(write.baseUrl) : undefined,
    dirty: write.kind !== 'none',
    valid: !endpoint || canSaveEndpoint(value, endpoint),
    saving,
    saveError,
    save,
  };
}
