// The endpoint of one of PI's built-in providers, as a login form shows it: the URL PI ships for it,
// and the override Cortex stores in its place, if any. Setting or clearing that override is the
// connections editor's job (a `pi-override` upsert or a remove); this module only reads.

import { mkdtempSync, rmSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createLogger } from '@core/log.js';
import {
  CONNECTIONS_FILE, isPiCustomConnection, piProviderConnections, readConnections,
} from '@core/connections-file.js';
import { loadPiRuntime, type LoadPiRuntimeOptions, type PiRuntimeLoadResult } from '../auth/pi-runtime.js';

const log = createLogger('pi-endpoint');

export interface PiProviderEndpoint {
  provider: string;
  /** The URL PI's own catalog gives the provider. Null when it has no single base URL (a regional
   *  cloud, a gateway that needs an account id) or PI does not know it. */
  defaultBaseUrl: string | null;
  /** The URL Cortex sends the provider's traffic to instead; null when none is stored. */
  baseUrl: string | null;
  /** The stored override carries a key of its own, which wins over the provider's login. */
  overrideKeyed: boolean;
  /** False for a provider Cortex defines in full (a custom provider): its URL is edited with it. */
  editable: boolean;
}

export interface PiEndpointDeps {
  file?: string;
  /** Built-in provider → base URL. Defaults to PI's catalog, read once per process. */
  builtinBaseUrls?: () => Promise<ReadonlyMap<string, string>>;
}

type RuntimeLoader = (options?: LoadPiRuntimeOptions) => Promise<PiRuntimeLoadResult>;

/**
 * PI's catalog with nothing layered on: a runtime over an empty scratch dir, so no models.json — the
 * user's or Cortex's — moves a URL. The runtime touches its auth file there, so the dir is removed.
 */
export async function readBuiltinBaseUrls(load: RuntimeLoader = loadPiRuntime): Promise<ReadonlyMap<string, string>> {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'cortex-pi-builtin-'));
  try {
    const result = await load({ authPath: path.join(dir, 'auth.json') });
    if (!result.available) return new Map();
    const urls = new Map<string, string>();
    for (const provider of result.runtime.getProviders()) {
      if (typeof provider.baseUrl === 'string' && provider.baseUrl.trim()) urls.set(provider.id, provider.baseUrl.trim());
    }
    return urls;
  } catch (error) {
    log.warn('Reading PI built-in endpoints failed:', error);
    return new Map();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

let builtinCache: Promise<ReadonlyMap<string, string>> | undefined;

/** The built-ins only change with the SDK, so one read serves the process; an empty read retries. */
function cachedBuiltinBaseUrls(): Promise<ReadonlyMap<string, string>> {
  builtinCache ??= readBuiltinBaseUrls().then((urls) => {
    if (urls.size === 0) builtinCache = undefined;
    return urls;
  });
  return builtinCache;
}

export async function piProviderEndpoint(provider: string, deps: PiEndpointDeps = {}): Promise<PiProviderEndpoint> {
  const stored = piProviderConnections(readConnections(deps.file ?? CONNECTIONS_FILE))
    .find((connection) => connection.provider === provider);
  if (stored && isPiCustomConnection(stored)) {
    return { provider, defaultBaseUrl: null, baseUrl: stored.baseUrl, overrideKeyed: !!stored.key, editable: false };
  }
  const builtin = await (deps.builtinBaseUrls ?? cachedBuiltinBaseUrls)();
  return {
    provider,
    defaultBaseUrl: builtin.get(provider) ?? null,
    baseUrl: stored?.baseUrl ?? null,
    overrideKeyed: !!stored?.key,
    editable: true,
  };
}
