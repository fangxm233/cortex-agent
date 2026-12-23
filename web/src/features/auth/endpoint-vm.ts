import type { PiProviderEndpoint } from '@cortex-agent/ui-contract';
import type { Vocab } from '@/i18n';

// The endpoint of a built-in PI provider, edited beside its API-key login and from its account row.
// A provider has one endpoint, shared by its default login and every account added to it, and it is
// stored as a `pi-override` connection — the same record Settings → Connections edits. The server
// re-validates every write; this module only decides what to send.

const URL_RE = /^https?:\/\/\S+$/i;

export type EndpointError = 'url-required' | 'url-scheme';

export const ENDPOINT_ERROR_VOCAB_KEYS = {
  'url-required': 'connErrUrlRequired',
  'url-scheme': 'connErrUrlScheme',
} as const satisfies Record<EndpointError, keyof Vocab>;

/** What saving the field does: nothing, drop the override, or store this URL as the override. */
export type EndpointWrite =
  | { kind: 'none' }
  | { kind: 'remove' }
  | { kind: 'set'; baseUrl: string };

/** A trailing slash or stray space does not make another endpoint. */
function sameUrl(a: string, b: string): boolean {
  const normal = (url: string) => url.trim().replace(/\/+$/, '');
  return normal(a) === normal(b);
}

/** The URL the provider's traffic goes to now: the override, else PI's own. */
export function currentEndpointUrl(endpoint: PiProviderEndpoint): string {
  return endpoint.baseUrl ?? endpoint.defaultBaseUrl ?? '';
}

/** A login shows the field where there is a URL to show: PI's own, or one stored in its place. */
export function loginShowsEndpoint(endpoint: PiProviderEndpoint | null | undefined): endpoint is PiProviderEndpoint {
  return !!endpoint?.editable && (endpoint.defaultBaseUrl !== null || endpoint.baseUrl !== null);
}

export function isDefaultEndpoint(value: string, endpoint: PiProviderEndpoint): boolean {
  return endpoint.defaultBaseUrl !== null && sameUrl(value, endpoint.defaultBaseUrl);
}

export function endpointError(value: string): EndpointError | undefined {
  const url = value.trim();
  if (url === '') return 'url-required';
  return URL_RE.test(url) ? undefined : 'url-scheme';
}

/**
 * Back to PI's own URL drops the override — unless the override carries a key of its own, which a
 * remove would delete with it; then the override keeps its key and takes PI's URL.
 */
export function endpointWrite(value: string, endpoint: PiProviderEndpoint): EndpointWrite {
  if (sameUrl(value, currentEndpointUrl(endpoint))) return { kind: 'none' };
  if (isDefaultEndpoint(value, endpoint)) {
    return endpoint.overrideKeyed ? { kind: 'set', baseUrl: endpoint.defaultBaseUrl! } : { kind: 'remove' };
  }
  return { kind: 'set', baseUrl: value.trim() };
}

/** A change is saved only when it is a valid URL; leaving the field as it was is always fine. */
export function canSaveEndpoint(value: string, endpoint: PiProviderEndpoint): boolean {
  const write = endpointWrite(value, endpoint);
  return write.kind !== 'set' || endpointError(write.baseUrl) === undefined;
}
