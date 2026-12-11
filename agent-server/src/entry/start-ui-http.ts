import * as path from 'node:path';
import * as fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseClientKind } from '@domain/telemetry/client-kind.js';
import { CLIENT_KIND_HEADER } from '@domain/telemetry/schema.js';
import { createAppRouter } from '@domain/ui-service/app-router.js';
import { createUiHttpHandler, createUiHttpServer, createAuthorizer } from '@platform/ui-http/ui-http-server.js';
import type {
  Authorizer, CustomRouteHandler, DeviceTokenMatcher, UiHttpHandler, UiHttpHandlerOptions, UiHttpServer,
} from '@platform/ui-http/ui-http-server.js';
import { createUiSessionStore, DEFAULT_SESSION_TTL_MS } from '@platform/ui-http/ui-session.js';
import {
  createUiAuthRoutes,
  createUiSessionProbeRoute,
  UI_LOGIN_PATH,
  UI_SESSION_PATH,
} from '@platform/ui-http/ui-auth-routes.js';
import { createUiDeviceRoutes, UI_PAIR_PATH } from '@platform/ui-http/ui-device-routes.js';
import { createUiDeviceStore } from '@platform/ui-http/ui-devices.js';
import { createPairingStore, PAIRING_FILE_NAME } from '@platform/ui-http/ui-pairing.js';
import { createOtaRoutes } from '@platform/ui-http/ui-ota.js';
import { createAppUpdateRoutes } from '@platform/ui-http/app-update.js';
import { isUpdateDevMode } from '@domain/system/server-update-check.js';
import { createForwardRoutes } from '@platform/ui-http/port-forward.js';
import { createDevicePortRoutes } from '@platform/ui-http/device-ports.js';
import { createFileRoutes } from '@platform/ui-http/file-routes.js';
import { createAgendaRoutes } from '@platform/ui-http/agenda-routes.js';
import { agendaIcs } from '@domain/agenda/agenda-ics.js';
import { BROWSER_STREAM_PATH, createBrowserStream } from '@platform/ui-http/browser-stream.js';
import {
  insertText, isTakenOver, listBrowserSessions, setTakeover, streamPort,
} from '@domain/browser/broker.js';
import { getOnlineDevices, sendCommand } from '@domain/remote/client-manager.js';
import { openDevicePort, closeDevicePort, listDevicePorts } from '@domain/remote/device-port.js';
import { accessVerifierFromEnv, type AccessJwtVerifier } from '@platform/ui-http/access-jwt.js';
import type { UiService } from '@domain/ui-service/types.js';
import { getClientToken } from '@core/auth.js';
import { DEFAULT_MAIN_PORT } from '@core/main-port.js';
import { createLogger } from '@core/log.js';
import { getSettings } from '@core/settings.js';
import { WORKSPACE_DIR, STORE_DIR, resolveWorkspaceRelPath } from '@core/paths.js';
import { projectStore } from '@domain/projects/project-store.js';
import { isUiHttpEnabled } from './ui-http-gate.js';
import { resolveMemoryFilePath } from '@domain/ui-service/query/memory.js';

const log = createLogger('ui-http');

/** Where browser sessions survive a daemon restart. Written 0600 by the store. */
const SESSIONS_FILE = path.join(STORE_DIR, 'ui-sessions.json');
/** Paired apps (token hashes). Written 0600 by the store. */
const DEVICES_FILE = path.join(STORE_DIR, 'ui-devices.json');

/**
 * Token login is ON unless explicitly switched off — a browser reaching this server can log in by
 * pasting the clientToken or a one-time pairing code, and an app can pair with a code. Opting out (`CORTEX_UI_TOKEN_LOGIN=0`) removes the login routes and
 * the cookie leg entirely, leaving the token header and (if configured) Cloudflare Access.
 *
 * Being on by default means every CORTEX_UI_HTTP deployment exposes a public POST /api/ui/login.
 * Behind Access the edge never lets an unauthenticated request reach it; on a directly exposed
 * port it is one more guessable door, guarded by a 32-byte random secret, a constant-time compare
 * and a fixed per-failure delay. See docs/browser-access.md.
 */
function isTokenLoginEnabled(env: NodeJS.ProcessEnv): boolean {
  const v = (env.CORTEX_UI_TOKEN_LOGIN ?? '').trim().toLowerCase();
  return !(v === '0' || v === 'false' || v === 'off' || v === 'no');
}

/** Session lifetime from env (days), falling back to the store's 30-day default. */
function sessionTtlMs(env: NodeJS.ProcessEnv): number {
  const days = Number((env.CORTEX_UI_SESSION_TTL_DAYS ?? '').trim());
  return Number.isFinite(days) && days > 0 ? days * 24 * 60 * 60 * 1000 : DEFAULT_SESSION_TTL_MS;
}

/**
 * Resolve the built SPA directory relative to this module's compiled location
 * (`agent-server/dist/entry/start-ui-http.js`). Two layouts are supported:
 *  - installed package: `web/dist` sits at the package root (`@cortex-agent/server/web/dist`,
 *    placed there by the `prepack` copy step) → `../../web/dist`.
 *  - monorepo dev-from-source: `web/dist` sits at the repo root → `../../../web/dist`.
 * Workspace/deploy override via `opts.spaDir` or `CORTEX_UI_SPA_DIR` takes precedence. Returns the
 * first candidate that exists on disk, so `serveSpaStub` still 404s cleanly (rather than a bogus
 * path) when web/ is not built. When none is located, returns undefined.
 */
function defaultSpaDir(): string | undefined {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const candidates = [
      path.resolve(here, '../../web/dist'), // installed package root
      path.resolve(here, '../../../web/dist'), // monorepo repo root
    ];
    return candidates.find((c) => fs.existsSync(c));
  } catch {
    return undefined;
  }
}

export interface StartUiHttpOptions {
  /** The composed UiService (real domain-backed instance in production; a fake in tests). */
  uiService: UiService;
  /** Token accessor the server accepts. Defaults to getClientToken (the shared secret clients carry). */
  getToken?: () => string;
  /** Env to read the startup gate/port from. Defaults to process.env (injectable for tests). */
  env?: NodeJS.ProcessEnv;
  /**
   * Directory of the built SPA to serve for non-tRPC paths. When omitted, resolved from
   * CORTEX_UI_SPA_DIR else the monorepo web/dist. Absent/missing on disk → 404 stub.
   */
  spaDir?: string;
  /** Explicit static CORS allow-list override; production reads runtime settings per request. */
  corsOrigins?: string[];
}

interface UiAuth {
  authorize: Authorizer;
  matchDeviceToken: DeviceTokenMatcher;
  tokenLogin: boolean;
  /** Reachable without a credential: login, app pairing and the boolean probe. */
  publicRoutes: string[];
  routes: Record<string, CustomRouteHandler>;
}

/**
 * Token login, pairing and paired apps behind one authorizer. The authorizer is handed to BOTH the
 * gate and the public /api/ui/session probe, so "am I authenticated?" is answered by the same
 * predicate that decides the next request — two copies would eventually disagree. With token login
 * off, only the probe and the paired-app list remain — so the SPA can say "token login is off here"
 * instead of showing a form that could never work.
 */
function createUiAuth(
  env: NodeJS.ProcessEnv, getToken: () => string, verifyAccessJwt: AccessJwtVerifier | undefined,
): UiAuth {
  const tokenLogin = isTokenLoginEnabled(env);
  const devices = createUiDeviceStore({ file: DEVICES_FILE });
  const matchDeviceToken = (token: string | undefined) => devices.match(token) !== undefined;
  const sessionStore = tokenLogin ? createUiSessionStore({ file: SESSIONS_FILE, ttlMs: sessionTtlMs(env) }) : undefined;
  const pairing = tokenLogin ? createPairingStore({ file: path.join(STORE_DIR, PAIRING_FILE_NAME) }) : undefined;
  const verifySession = sessionStore ? (sid: string | undefined) => sessionStore.verify(sid) : undefined;
  const authorize = createAuthorizer({ getToken, matchDeviceToken, verifySession, verifyAccessJwt });
  const loginRoutes = sessionStore && pairing
    ? createUiAuthRoutes({
      store: sessionStore, getToken, authorize, ttlMs: sessionTtlMs(env), redeemCode: (code) => pairing.redeem(code),
    })
    : createUiSessionProbeRoute(authorize);
  return {
    authorize, matchDeviceToken, tokenLogin,
    publicRoutes: tokenLogin ? [UI_LOGIN_PATH, UI_SESSION_PATH, UI_PAIR_PATH] : [UI_SESSION_PATH],
    routes: { ...loginRoutes, ...createUiDeviceRoutes({ devices, pairing }) },
  };
}

/** Custom routes beyond auth: files, OTA, app update, port discovery and the agent browser. */
function uiCustomRoutes(
  spaDir: string | undefined, browserRoutes: Record<string, CustomRouteHandler>,
): Record<string, CustomRouteHandler> {
  return {
    // Composer uploads, workspace downloads and board assets.
    ...createFileRoutes({
      attachmentsDir: path.join(WORKSPACE_DIR, 'attachments'),
      resolveWorkspaceRelPath,
      projectContextDir: (projectId) => projectStore.get(projectId)?.contextDir,
      resolveMemoryFilePath,
    }),
    // The agenda export as a download (a GET URL the Android download manager can save).
    ...createAgendaRoutes({ exportIcs: (req) => agendaIcs.exportIcs(req) }),
    // Frontend OTA: serves the built SPA as a manifest + ZIP bundle so the desktop shell can
    // self-update its frontend. Empty (disabled) when the SPA is not built. Same auth gate as tRPC.
    ...createOtaRoutes(spaDir),
    // App shell self-update: advertises the newest GitHub release carrying native app assets
    // (capped at this server's version) so the shell can offer a one-prompt update. JSON only —
    // the binaries download straight from the GitHub CDN. Same auth gate as tRPC.
    // A dev server never advertises app releases: see AppUpdateRouteOptions.devMode.
    ...createAppUpdateRoutes({ devMode: isUpdateDevMode() }),
    // Listening-port discovery for the desktop port forward: tells the shell which loopback
    // services exist here so the Ports list can offer them. Same auth gate as tRPC.
    ...createForwardRoutes(),
    // The same discovery and mapping for ports that live on a connected device instead of here.
    // A device is outbound-only, so the server asks it to dial back and hands out a loopback port
    // that stands in for the remote one.
    ...createDevicePortRoutes({
      listDevices: getOnlineDevices,
      runOnDevice: async (device, command) => {
        const result = await sendCommand(device, { action: 'bash', params: { command }, timeout: 10_000 });
        return typeof result?.stdout === 'string' ? result.stdout : '';
      },
      openDevicePort,
      closeDevicePort,
      listDevicePorts,
    }),
    ...browserRoutes,
  };
}

function logUiEnabled(where: string, spaDir: string | undefined, corsOrigins: string[], access: boolean, tokenLogin: boolean): void {
  log.info(
    `Web UI enabled — tRPC HTTP+SSE on ${where}` +
      (spaDir ? ` (SPA: ${spaDir})` : ' (SPA: not built — non-tRPC paths 404)') +
      (corsOrigins.length > 0 ? ` (CORS allow-list: ${corsOrigins.join(', ')})` : '') +
      (access ? ' (Cloudflare Access JWT path enabled)' : '') +
      (tokenLogin ? ' (browser token login enabled)' : ' (browser token login disabled)'),
  );
}

/**
 * Everything the UI handler needs, built from the injected UiService and the env: the AppRouter,
 * the auth gate (x-cortex-token, a session cookie, or Cloudflare Access), the custom routes and the
 * agent-browser stream. Null when the CORTEX_UI_HTTP gate is off.
 */
function buildUiHttpOptions(opts: StartUiHttpOptions, where: string): UiHttpHandlerOptions | null {
  const env = opts.env ?? process.env;
  if (!isUiHttpEnabled(env)) return null;
  const corsOrigins = opts.corsOrigins ?? (() => getSettings().uiCorsOrigins);
  const spaDir = opts.spaDir ?? env.CORTEX_UI_SPA_DIR ?? defaultSpaDir();
  // Cloudflare Access JWT verifier (the browser auth path), built from CORTEX_ACCESS_TEAM_DOMAIN +
  // CORTEX_ACCESS_AUD (optional CORTEX_ACCESS_CERTS_URL). Unset → undefined, and the gate degrades
  // to token-only.
  const verifyAccessJwt = accessVerifierFromEnv(env);
  const getToken = opts.getToken ?? getClientToken;
  const auth = createUiAuth(env, getToken, verifyAccessJwt);
  // The agent's browser, live in the app: session list, takeover, typed text, and the stream itself.
  const browserStream = createBrowserStream({
    listSessions: listBrowserSessions, streamPort, setTakeover, isTakenOver, insertText,
  });
  const initialCorsOrigins = typeof corsOrigins === 'function' ? corsOrigins() : corsOrigins;
  logUiEnabled(where, spaDir, initialCorsOrigins, !!verifyAccessJwt, auth.tokenLogin);
  return {
    router: createAppRouter(opts.uiService),
    getToken,
    matchDeviceToken: auth.matchDeviceToken,
    spaDir,
    corsOrigins,
    authorize: auth.authorize,
    createContext: (req) => ({ client: parseClientKind(req.headers[CLIENT_KIND_HEADER]) }),
    publicRoutes: auth.publicRoutes,
    customRoutes: { ...auth.routes, ...uiCustomRoutes(spaDir, browserStream.routes) },
    upgradeRoutes: { [BROWSER_STREAM_PATH]: browserStream },
    portForward: env.CORTEX_PORT_FORWARD !== '0',
  };
}

/**
 * The Web UI's request and upgrade handlers, for the daemon to mount on its main server. Null when
 * the CORTEX_UI_HTTP env gate is off (clean skip). The caller owns the handler's close().
 */
export function createUiHttp(opts: StartUiHttpOptions, where: string): UiHttpHandler | null {
  const options = buildUiHttpOptions(opts, where);
  return options ? createUiHttpHandler(options) : null;
}

/**
 * The Web UI on a server of its own, on CORTEX_UI_PORT (default: the main port's default), bound
 * 127.0.0.1. Used by the standalone dev script and tests; the daemon serves the UI from its main
 * server instead (createUiHttp). Returns null when the CORTEX_UI_HTTP env gate is off. The caller
 * owns the handle and must call close() on shutdown.
 */
export function startUiHttpServer(opts: StartUiHttpOptions): UiHttpServer | null {
  const env = opts.env ?? process.env;
  // parseInt(undefined/'')→NaN falls back; a valid 0 (ephemeral, for tests) is preserved.
  const parsedPort = parseInt(env.CORTEX_UI_PORT ?? '', 10);
  const port = Number.isNaN(parsedPort) ? DEFAULT_MAIN_PORT : parsedPort;
  const options = buildUiHttpOptions(opts, `127.0.0.1:${port}`);
  return options ? createUiHttpServer({ ...options, port, host: '127.0.0.1' }) : null;
}
