type NativeArgs = Record<string, unknown>;
type NativeUnlisten = () => unknown;
type NativeEventHandler = (event: unknown) => void;
type NativeBackHandler = (payload: unknown) => void;

interface NativeGlobal {
  core?: { invoke?: (command: string, args?: NativeArgs) => Promise<unknown> };
  event?: { listen?: (event: string, handler: NativeEventHandler) => Promise<NativeUnlisten> };
  app?: { onBackButtonPress?: (handler: NativeBackHandler) => Promise<unknown> };
}

export interface NativeForwardInfo {
  remotePort: number;
  localPort: number;
  url: string;
}

export interface NativeNotificationStatus {
  enabled: boolean;
  running: boolean;
  permissionGranted: boolean;
  scope: string;
  /** Absent on shells that predate native turn-completion notifications. */
  completionNotifications?: boolean;
  /** True when the background service posts agenda reminders itself; absent on older shells. */
  agendaReminders?: boolean;
}

/** One channel of a native update check: what the shell found for `ui` / `shell`. */
export interface ChannelOutcome<T> {
  status: 'available' | 'current' | 'skipped' | 'error';
  update?: T;
  reason?: string;
}

/** Raw `check_for_updates` payload. Mirrors update_checks.rs, including the nullable fields the
 *  native side serialises; the update feature parses this into its own richer report. */
export interface NativeCheckReport {
  ui: ChannelOutcome<{ version: string; fromVersion: string | null; size: number }>;
  shell: ChannelOutcome<{
    version: string; releaseUrl: string | null; notes: string | null; size: number; kind: string;
  }>;
}

export interface NativeNotificationAction {
  actionId: string;
  scope: string;
  kind: 'session' | 'approvals' | 'sessions' | 'agenda';
  sessionId?: string;
  projectId?: string;
  approvalId?: string;
  /** kind 'agenda': the reminded item and its occurrence date. */
  itemId?: string;
  occurrence?: string;
}

/** `setup_probe`: what the machine already has (desktop/src-tauri/src/setup.rs `SetupProbe`). */
export interface NativeSetupProbe {
  node: string | null;
  nodeOk: boolean;
  npm: string | null;
  git: string | null;
  cortexBin: string | null;
  serverVersion: string | null;
  serverOk: boolean;
  homeExists: boolean;
  hostname: string | null;
  os: string;
}

/** `uninstall_info`: what the uninstaller can remove here (desktop/src-tauri/src/uninstall.rs). */
/** `external`: registered from the terminal (`cortex init`), so the app leaves it alone. */
export type NativeAutostartState = 'on' | 'off' | 'external';

export interface NativeUninstallInfo {
  /** A server this app installed lives on this machine. */
  localServer: boolean;
  /** Its Cortex home — removed with the server when data is deleted. */
  home: string | null;
  /** The app's own data directories. */
  appData: string[];
  /** How the app itself goes: the NSIS uninstaller, the Trash, deleting a file, a package, or by hand. */
  removal: 'installer' | 'trash' | 'file' | 'package' | 'manual';
  appLocation: string | null;
  /** Started by the Windows uninstaller, which removes the program files after this window closes. */
  fromInstaller: boolean;
}

export type NativeUninstallStepName = 'autostart' | 'daemon' | 'terminal' | 'runtime' | 'data' | 'credentials' | 'app';
export type NativeUninstallStepStatus = 'done' | 'skipped' | 'failed' | 'manual' | 'deferred';
export interface NativeUninstallStep {
  step: NativeUninstallStepName;
  status: NativeUninstallStepStatus;
  detail?: string;
}

/** The `cortex init --answers` document the local setup sends. */
export interface NativeSetupAnswers {
  /** Only an explicit failed-start repair may replace the current POSIX daemon. */
  restartDaemon?: boolean;
  lang: string;
  machineName: string;
  backends: string[];
  installService: boolean;
  /** Explicit terminal-command choice (`cortex path install` / `remove`); unset leaves it to the server. */
  installCli?: boolean;
  /** Unset lets the server keep its configured port, or pick the first free one from 26789. */
  port?: number;
  /** Internal setup intent: reuse the configured UI port when enabling an existing endpoint. */
  preserveEndpoint?: boolean;
  /** The new server's telemetry setting; the shell adds its install id before handing it to init. */
  telemetry?: { enabled: boolean };
}

/** A shell panic recorded on an earlier run (`telemetry_take_native_crash`). */
export interface NativeCrashRecord {
  at: string;
  message: string;
  stack: string;
  appVersion: string;
}

export type DesktopNotificationAction = DesktopNotificationTarget & {
  actionId: string;
  serverUrl: string;
};

/** What a desktop notification click routes to; shells older than agenda reminders drop the agenda pair. */
export type DesktopNotificationTarget = {
  sessionId?: string;
  projectId?: string;
  agendaItemId?: string;
  agendaOccurrence?: string;
};

/** Connection metadata returned/injected by the shell; older shells omit onboarding intent. */
export interface NativePageConfig {
  serverUrl: string | null;
  token: string | null;
  providerSetupPending?: boolean;
}

interface NativeCommandMap {
  desktop_notifications_post: {
    args: { title: string; body: string; data?: DesktopNotificationTarget; action?: string };
    result: void;
  };
  desktop_notifications_pending: { args: undefined; result: { actions: DesktopNotificationAction[] } };
  desktop_notifications_ack: { args: { actionId: string }; result: void };
  setup_claude_status: { args: undefined; result: { installed: boolean; version: string | null } };
  setup_install_claude: { args: undefined; result: { installed: boolean; version: string | null } };
  mobile_notifications_configure: {
    args: { enabled: boolean; locale: string; completionNotifications: boolean };
    result: NativeNotificationStatus;
  };
  mobile_notifications_status: { args: undefined; result: NativeNotificationStatus };
  'plugin:cortex-notifications|post': {
    args: { title: string; body: string; data?: Record<string, string> }; result: unknown;
  };
  'plugin:cortex-notifications|pending_actions': {
    args: undefined; result: { actions: NativeNotificationAction[] };
  };
  'plugin:cortex-notifications|ack_action': { args: { actionId: string }; result: unknown };
  'plugin:cortex-notifications|visible_session': { args: { sessionId: string }; result: unknown };
  get_connection_config: { args: undefined; result: NativePageConfig };
  connect: {
    args: { serverUrl: string; token: string; local?: { cortexBin: string; providerSetupPending?: boolean } };
    result: NativePageConfig | null;
  };
  finish_provider_setup: { args: { serverUrl: string; token: string }; result: void };
  disconnect: { args: undefined; result: unknown };
  // Local install (desktop only). `run` tags the `setup-log` lines the command streams.
  setup_probe: { args: undefined; result: NativeSetupProbe };
  setup_install_server: {
    args: { run: string }; result: { cortexBin: string; serverVersion: string | null };
  };
  // Cancels only the active download / initial installation, never an existing daemon.
  setup_cancel_install: { args: undefined; result: unknown };
  // The setup screen's language, carried by the setup steps the shell reports.
  setup_telemetry_lang: { args: { lang: string }; result: unknown };
  // A panic recorded on an earlier run, removed as it is taken; null when there is none.
  telemetry_take_native_crash: { args: undefined; result: NativeCrashRecord | null };
  setup_run_init: {
    args: { run: string; bin: string; answers: NativeSetupAnswers };
    result: { version: string | null; clientToken: string | null; uiUrl: string | null };
  };
  setup_enable_ui: { args: { run: string; bin: string; port?: number }; result: { url: string; token: string } };
  setup_start_daemon: { args: { run: string; bin: string; url: string; token: string; restart?: boolean }; result: boolean };
  setup_enable_autostart: { args: { run: string }; result: boolean };
  // Start at login for a local install; both reject on a remote connection and on Android.
  autostart_status: { args: undefined; result: NativeAutostartState };
  autostart_set: { args: { enabled: boolean }; result: NativeAutostartState };
  // Stop a local install's server, then quit; both reject on a remote connection.
  local_server_status: { args: undefined; result: null };
  local_server_stop: { args: undefined; result: null };
  setup_terminal_cli: { args: { run: string; bin: string; enabled: boolean }; result: null };
  // Uninstaller (desktop only). `uninstall_open` hands over to it from the workbench and quits;
  // the rest run in the uninstaller's own window (`cortex-desktop --uninstall`).
  uninstall_open: { args: undefined; result: null };
  uninstall_info: { args: undefined; result: NativeUninstallInfo };
  uninstall_run: { args: { scope: 'app' | 'server'; deleteData: boolean }; result: NativeUninstallStep[] };
  uninstall_exit: { args: { proceed: boolean }; result: null };
  check_for_updates: { args: undefined; result: NativeCheckReport };
  get_app_update: { args: undefined; result: unknown };
  install_app_update: { args: undefined; result: unknown };
  skip_app_update: { args: undefined; result: unknown };
  // Shell-local update prefs (`<appDataDir>/updates/prefs.json`); both answer an UpdatePrefs object.
  get_update_prefs: { args: undefined; result: unknown };
  set_update_silent: { args: { silent: boolean }; result: unknown };
  get_staged_update: { args: undefined; result: unknown };
  apply_frontend_update: { args: undefined; result: unknown };
  save_download: { args: { name: string; bytes: number[] }; result: string };
  open_path: { args: { path: string }; result: unknown };
  reveal_path: { args: { path: string }; result: unknown };
  'plugin:cortex-download|download': {
    args: { url: string; fileName: string; token: string | undefined };
    result: unknown;
  };
  forward_start: { args: { port: number }; result: NativeForwardInfo };
  forward_stop: { args: { port: number }; result: unknown };
  forward_list: { args: undefined; result: NativeForwardInfo[] };
  // Every `plugin:` command needs a grant in desktop/src-tauri/capabilities/default.json (core ones
  // an explicit `core:<plugin>:allow-<command>`); an ungranted command fails silently.
  // native-bridge.contract.test.ts checks this map against the grants and the shell's handlers.
  'plugin:app|exit': { args: { code: number }; result: unknown };
  // ── Window chrome (desktop only; the app draws its own title bar) ──
  // Arg shapes mirror @tauri-apps/api, which always passes the window label — see
  // node_modules/@tauri-apps/api/window.js.
  'plugin:window|minimize': { args: { label: string }; result: unknown };
  'plugin:window|maximize': { args: { label: string }; result: unknown };
  'plugin:window|unmaximize': { args: { label: string }; result: unknown };
  'plugin:window|toggle_maximize': { args: { label: string }; result: unknown };
  'plugin:window|close': { args: { label: string }; result: unknown };
  'plugin:window|is_maximized': { args: { label: string }; result: boolean };
  'plugin:window|is_fullscreen': { args: { label: string }; result: boolean };
  'plugin:window|set_fullscreen': { args: { label: string; value: boolean }; result: unknown };
  'plugin:webview|set_webview_zoom': { args: { label: string; value: number }; result: unknown };
  'plugin:webview|internal_toggle_devtools': { args: { label: string }; result: unknown };
  'plugin:app|version': { args: undefined; result: string };
  // macOS system menu bar. The shell builds the real menu from the model the SPA already owns, so
  // labels stay translated and check marks stay in sync without a second definition. Returns false
  // on Windows / Linux, where the bar is drawn inside the window instead.
  set_native_menu: { args: { spec: unknown }; result: boolean };
}

export type NativeCapability = 'invoke' | 'events' | 'back';
export type NativeUnsubscribe = () => void;
export type NativeInvokeResult<T> =
  | { ok: true; value: T }
  | { ok: false; reason: 'unavailable' }
  | { ok: false; reason: 'failed'; error: unknown };

type NativeCommand = keyof NativeCommandMap;
type CommandArgs<K extends NativeCommand> = NativeCommandMap[K]['args'] extends undefined
  ? [args?: undefined]
  : [args: NativeCommandMap[K]['args']];
type CommandResult<K extends NativeCommand> = NativeCommandMap[K]['result'];
type NativeEventName = 'app-update-available' | 'frontend-update-staged' | 'native-menu' | 'setup-log'
  | 'desktop-notification-action';

function readNativeGlobal(): NativeGlobal | undefined {
  const value: unknown = Reflect.get(globalThis, '__TAURI__');
  if (!value || typeof value !== 'object') return undefined;
  return value as NativeGlobal;
}

export function nativeCapabilities(): Record<NativeCapability, boolean> {
  const native = readNativeGlobal();
  return {
    invoke: typeof native?.core?.invoke === 'function',
    events: typeof native?.event?.listen === 'function',
    back: typeof native?.app?.onBackButtonPress === 'function',
  };
}

export function hasNativeCapability(capability: NativeCapability): boolean {
  return nativeCapabilities()[capability];
}

export async function safeInvoke<K extends NativeCommand>(
  command: K,
  ...[args]: CommandArgs<K>
): Promise<NativeInvokeResult<CommandResult<K>>> {
  const core = readNativeGlobal()?.core;
  if (typeof core?.invoke !== 'function') return { ok: false, reason: 'unavailable' };
  try {
    const value = await core.invoke(command, args);
    return { ok: true, value: value as CommandResult<K> };
  } catch (error) {
    return { ok: false, reason: 'failed', error };
  }
}

/** `safeInvoke` for callers that treat any failure as an error: rejects with the native error. */
export async function invokeNative<K extends NativeCommand>(
  command: K,
  ...[args]: CommandArgs<K>
): Promise<CommandResult<K>> {
  const result = await safeInvoke(command, ...([args] as CommandArgs<K>));
  if (result.ok) return result.value;
  throw result.reason === 'failed' ? result.error : new Error('native-unavailable');
}

function idempotent(unsubscribe: NativeUnlisten): NativeUnsubscribe {
  let done = false;
  return () => {
    if (done) return;
    done = true;
    try {
      void Promise.resolve(unsubscribe()).catch(() => {});
    } catch {
      // A torn-down native listener is already in the desired state.
    }
  };
}

function eventPayload(event: unknown): unknown {
  if (!event || typeof event !== 'object') return undefined;
  return Reflect.get(event, 'payload');
}

export async function listenNativeEvent(
  event: NativeEventName,
  handler: (payload: unknown) => void,
): Promise<NativeUnsubscribe> {
  const events = readNativeGlobal()?.event;
  if (typeof events?.listen !== 'function') return idempotent(() => {});
  try {
    const unlisten = await events.listen(event, (nativeEvent) => {
      handler(eventPayload(nativeEvent));
    });
    return idempotent(typeof unlisten === 'function' ? unlisten : () => {});
  } catch {
    return idempotent(() => {});
  }
}

function listenerUnregister(listener: unknown): NativeUnlisten {
  if (!listener || typeof listener !== 'object') return () => {};
  const unregister: unknown = Reflect.get(listener, 'unregister');
  return typeof unregister === 'function' ? () => unregister.call(listener) : () => {};
}

/** Missing commands on an older APK are compatibility, not successful delivery. */
export function isNativeCommandMissing(result: NativeInvokeResult<unknown>): boolean {
  if (result.ok) return false;
  if (result.reason === 'unavailable') return true;
  return /(?:command|plugin).*(?:not found|unknown|not registered)|unknown command|not implemented/i.test(String(result.error));
}

export async function mobileNotificationStatus(): Promise<NativeNotificationStatus | null> {
  const result = await safeInvoke('mobile_notifications_status');
  if (isNativeCommandMissing(result)) return null;
  if (!result.ok) throw new Error('Unable to read native notification status');
  const status = result.value;
  const optional = ['completionNotifications', 'agendaReminders'].map((key) => status && Reflect.get(status, key));
  if (!status || typeof status.scope !== 'string'
    || !['enabled', 'running', 'permissionGranted'].every((key) => typeof Reflect.get(status, key) === 'boolean')
    || optional.some((value) => value !== undefined && typeof value !== 'boolean')) {
    throw new Error('Invalid native notification status');
  }
  return status;
}

/** Which session is on screen; older shells lack the command and simply keep posting. */
export async function setNativeVisibleSession(sessionId: string | null): Promise<void> {
  await safeInvoke('plugin:cortex-notifications|visible_session', { sessionId: sessionId ?? '' });
}

function notificationAction(value: unknown): NativeNotificationAction | null {
  if (!value || typeof value !== 'object') return null;
  const action = value as NativeNotificationAction;
  if (typeof action.actionId !== 'string' || !action.actionId) return null;
  if (typeof action.scope !== 'string' || !action.scope) return null;
  if (!['session', 'sessions', 'approvals', 'agenda'].includes(action.kind)) return null;
  return action;
}

function retainedActionHandler(
  cb: (action: NativeNotificationAction) => void | boolean | Promise<void | boolean>,
  disposed: () => boolean,
  settled: () => void,
) {
  const handled = new Set<string>();
  const pending = new Set<string>();
  const retries = new Map<string, NativeNotificationAction>();
  let tail = Promise.resolve();
  const receive = (value: unknown) => {
    const action = notificationAction(value);
    if (disposed() || !action || pending.has(action.actionId)) return;
    pending.add(action.actionId);
    retries.delete(action.actionId);
    let retry = true;
    tail = tail.then(async () => {
      if (disposed()) return;
      const status = await mobileNotificationStatus();
      if (disposed()) return;
      if (!status?.scope || action.scope !== status.scope) {
        // Another server's retained actions wait for a future focus/resume drain.
        retry = false;
        return;
      }
      if (!handled.has(action.actionId)) {
        // Successful navigation may itself unmount the listener; it still must be acknowledged.
        if (await cb(action) === false) return;
        handled.add(action.actionId);
      }
      const ack = await safeInvoke('plugin:cortex-notifications|ack_action', { actionId: action.actionId });
      retry = !ack.ok && !isNativeCommandMissing(ack);
    }).catch(() => {}).finally(() => {
      pending.delete(action.actionId);
      if (disposed()) return;
      if (retry) retries.set(action.actionId, action);
      settled();
    });
  };
  return {
    receive,
    hasPending: () => retries.size > 0,
    retry: () => [...retries.values()].forEach(receive),
  };
}

const ACTION_RETRY_DELAYS = [1_000, 2_000, 4_000, 8_000, 16_000];

/** Register before draining; retry failures in bounded foreground bursts until acknowledged. */
export async function listenNativeNotificationActions(
  cb: (action: NativeNotificationAction) => void | boolean | Promise<void | boolean>,
  signal?: AbortSignal,
): Promise<NativeUnsubscribe> {
  let disposed = signal?.aborted ?? false;
  let unregister = () => {};
  let registered = false;
  let draining = false;
  let drainFailed = false;
  let retryAttempt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const foreground = () => typeof document === 'undefined' || document.visibilityState !== 'hidden';
  const clearRetry = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
  const scheduleRetry = () => {
    if (!drainFailed && !actions.hasPending()) { clearRetry(); return; }
    if (disposed || !registered || !foreground() || timer !== undefined
      || retryAttempt >= ACTION_RETRY_DELAYS.length) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (disposed || !foreground()) return;
      retryAttempt++;
      actions.retry();
      if (drainFailed) void drain();
    }, ACTION_RETRY_DELAYS[retryAttempt]);
  };
  const actions = retainedActionHandler(cb, () => disposed, scheduleRetry);
  const drain = async () => {
    if (disposed || !registered || draining) return;
    draining = true;
    try {
      const result = await safeInvoke('plugin:cortex-notifications|pending_actions');
      if (disposed) return;
      drainFailed = !result.ok && !isNativeCommandMissing(result);
      if (result.ok) result.value.actions.forEach(actions.receive);
    } catch {
      drainFailed = true;
    } finally {
      draining = false;
      scheduleRetry();
    }
  };
  const resume = () => {
    clearRetry();
    if (disposed || !registered || !foreground()) return;
    retryAttempt = 0;
    actions.retry();
    void drain();
  };
  const receive = (value: unknown) => {
    if (disposed) return;
    retryAttempt = 0;
    actions.receive(value);
  };
  const off = idempotent(() => {
    disposed = true;
    clearRetry();
    signal?.removeEventListener('abort', off);
    if (typeof window !== 'undefined') {
      window.removeEventListener('focus', resume);
      window.removeEventListener('online', resume);
    }
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', resume);
    unregister();
  });
  if (disposed) return off;
  signal?.addEventListener('abort', off, { once: true });
  try {
    const { addPluginListener } = await import('@tauri-apps/api/core');
    if (disposed) return off;
    const listener = await addPluginListener('cortex-notifications', 'actionPerformed', receive);
    unregister = idempotent(() => listener.unregister());
    if (disposed) { unregister(); return off; }
    registered = true;
    if (typeof window !== 'undefined') {
      window.addEventListener('focus', resume);
      window.addEventListener('online', resume);
    }
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', resume);
    await drain();
  } catch { off(); }
  return off;
}

export function listenNativeBack(handler: (payload: unknown) => void): NativeUnsubscribe {
  const app = readNativeGlobal()?.app;
  if (typeof app?.onBackButtonPress !== 'function') return idempotent(() => {});
  let pending: Promise<unknown>;
  try {
    pending = Promise.resolve(app.onBackButtonPress(handler));
  } catch {
    return idempotent(() => {});
  }
  let disposed = false;
  let unregister: NativeUnsubscribe | undefined;
  void pending.then((listener) => {
    unregister = idempotent(listenerUnregister(listener));
    if (disposed) unregister();
  }).catch(() => {});
  return idempotent(() => {
    disposed = true;
    unregister?.();
  });
}
