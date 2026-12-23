import {
  createCredentialInventory, piProviderEndpoint, type ConnectionView, type PiProviderEndpoint,
} from '@domain/connections/index.js';
import type { UiServiceDeps, QueryParams } from '../types.js';

/** Every connection this host has, Claude's subscription first. Views carry a key hint, never a key. */
export async function handleConnectionsList(
  deps: UiServiceDeps,
  _params: QueryParams<'connections.list'>,
): Promise<ConnectionView[]> {
  return createCredentialInventory({ file: deps.connectionEditor?.file }).list();
}

/** A PI provider's own URL and the override stored in its place, for the login form's endpoint
 *  field. Never a key: only whether the override holds one. */
export async function handleConnectionsEndpoint(
  deps: UiServiceDeps,
  params: QueryParams<'connections.endpoint'>,
): Promise<PiProviderEndpoint> {
  return piProviderEndpoint(params.provider, {
    file: deps.connectionEditor?.file,
    ...(deps.piBuiltinBaseUrls ? { builtinBaseUrls: deps.piBuiltinBaseUrls } : {}),
  });
}
