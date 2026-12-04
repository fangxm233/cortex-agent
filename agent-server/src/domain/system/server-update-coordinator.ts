import { compareCalVer } from '@core/calver.js';
import { getSettings } from '@core/settings.js';
import { CORTEX_VERSION } from '@core/version.js';
import { checkFailed, failureOf } from './server-update-failure.js';
import type { UpdateChoice, UpdatePrompt } from './update-prompt.js';
import type { UpdateState } from './update-state.js';
import {
  answerServerUpdatePrompt, getServerUpdateStatus, queueAutoServerUpdate, reportServerUpdateFailed,
} from './update-ui-state.js';

export interface SystemUpdateCheckResult {
  status: 'available' | 'current' | 'skipped' | 'error';
  update?: { version: string };
  reason?: string;
  /** Why an `error` happened: `timeout`, `npm_exit:<code>`, `npm_spawn`, `bad_version` or `exception:<name>`. */
  failure?: string;
  /** Redacted explanation of `failure` (npm's stderr tail, an error message). Never sent to telemetry. */
  detail?: string;
}

export interface ServerUpdateCoordinatorDeps {
  prompt: UpdatePrompt;
  /** Throws `UpdateLookupError` to say why the lookup failed. */
  getLatest: () => string | null | Promise<string | null>;
  /** Install `version` once no turn is running; reports its own progress and failure. */
  installWhenIdle: (version: string) => void;
  loadState: () => UpdateState | null;
  saveState: (state: UpdateState) => void;
  now: () => string;
  isDevMode: () => boolean;
}

interface PendingPrompt {
  version: string;
  answer: Promise<UpdateChoice | null>;
}

/** Above the npm lookup's own 15s timeout, so that one fires first and keeps npm's stderr. */
const DISCOVERY_TIMEOUT_MS = 20_000;
const TIMED_OUT = Symbol('timed out');
const VERSION_RE = /^\d+\.\d+\.\d+(?:-\d+)?$/;

function available(version: string): SystemUpdateCheckResult {
  return { status: 'available', update: { version } };
}

/** Bound discovery independently of consent, including an injected/stalled registry probe. */
async function boundedLatest(
  getLatest: ServerUpdateCoordinatorDeps['getLatest'],
): Promise<string | null | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), DISCOVERY_TIMEOUT_MS);
    timer.unref?.();
  });
  try {
    return await Promise.race([Promise.resolve().then(getLatest), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** One instance per application: timers and the API share both discovery and prompt ownership. */
export class ServerUpdateCoordinator {
  private inFlight: Promise<SystemUpdateCheckResult> | null = null;
  private pending: PendingPrompt | null = null;
  private latestVersion: string | null = null;
  private promptFailure: SystemUpdateCheckResult | null = null;
  private decision: Promise<UpdateChoice | null> = Promise.resolve(null);

  constructor(private readonly deps: ServerUpdateCoordinatorDeps) {}

  check(): Promise<SystemUpdateCheckResult> {
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.discover()
      .catch(failureOf)
      .finally(() => { this.inFlight = null; });
    return this.inFlight;
  }

  /** Compatibility for the original waiting API; runtime callers use bounded check(). */
  async checkAndWait(): Promise<{ action: UpdateChoice | null; latestVersion: string | null }> {
    await this.check();
    return { action: await this.decision, latestVersion: this.latestVersion };
  }

  private skipReason(): string | null {
    if (getSettings().serverUpdateDisable) return 'disabled';
    if (this.deps.isDevMode()) return 'dev_mode';
    const { state } = getServerUpdateStatus();
    if (state === 'waiting' || state === 'installing' || state === 'restarting') return 'update_in_progress';
    return null;
  }

  private async discover(): Promise<SystemUpdateCheckResult> {
    const reason = this.skipReason();
    if (reason) return { status: 'skipped', reason };
    return this.lookup();
  }

  private async lookup(): Promise<SystemUpdateCheckResult> {
    const version = await boundedLatest(this.deps.getLatest);
    if (version === TIMED_OUT) return checkFailed('timeout');
    if (!version || !VERSION_RE.test(version)) return checkFailed('bad_version', version ?? undefined);
    // Consent may have started installation while the registry request was in flight.
    const reason = this.skipReason();
    if (reason) return { status: 'skipped', reason };
    this.latestVersion = version;
    return this.resolveVersion(version);
  }

  private resolveVersion(version: string): Promise<SystemUpdateCheckResult> | SystemUpdateCheckResult {
    if (compareCalVer(version, CORTEX_VERSION) <= 0) return this.current();
    const state = this.deps.loadState() ?? {};
    if (state.skippedVersion === version) return { status: 'skipped', reason: 'version_skipped' };
    if (getSettings().serverAutoUpdate) return this.autoInstall(version, state);
    if (this.pending?.version === version) return available(version);
    return this.openPrompt(version, state);
  }

  /** The setting is the consent: install and restart as soon as no turn is running. */
  private autoInstall(version: string, state: UpdateState): SystemUpdateCheckResult {
    this.deps.saveState({ ...state, lastCheckedAt: this.deps.now() });
    this.pending = null;
    queueAutoServerUpdate(version);
    try {
      this.deps.installWhenIdle(version);
    } catch (error) {
      reportServerUpdateFailed(error instanceof Error ? error.message : String(error));
      this.decision = Promise.resolve(null);
      return failureOf(error);
    }
    this.decision = Promise.resolve('apply');
    return { ...available(version), reason: 'auto_install' };
  }

  private current(): SystemUpdateCheckResult {
    if (this.pending) {
      this.pending = null;
      answerServerUpdatePrompt('cancel');
      this.decision = Promise.resolve(null);
    }
    return { status: 'current' };
  }

  private async openPrompt(version: string, state: UpdateState): Promise<SystemUpdateCheckResult> {
    const prompted = { ...state, lastCheckedAt: this.deps.now(), lastPromptedVersion: version };
    this.deps.saveState(prompted);
    // ask() synchronously publishes the existing UI prompt before discovery can return.
    const answer = this.deps.prompt.ask({ latestVersion: version });
    this.pending = { version, answer };
    this.promptFailure = null;
    this.decision = this.handleDecision(this.pending, prompted);
    // Observe an immediately rejected prompt, without ever awaiting user consent.
    await Promise.resolve();
    return this.promptFailure ?? available(version);
  }

  private async handleDecision(
    pending: PendingPrompt, state: UpdateState,
  ): Promise<UpdateChoice | null> {
    try {
      const choice = await pending.answer;
      if (this.pending !== pending) return null;
      return this.acceptChoice(choice, pending.version, state);
    } catch (error) {
      return this.failDecision(pending, error);
    } finally {
      // Superseding ask() null-settles the old promise after the new owner is installed.
      if (this.pending === pending) this.pending = null;
    }
  }

  private failDecision(pending: PendingPrompt, error: unknown): null {
    if (this.pending !== pending) return null;
    this.promptFailure = failureOf(error);
    reportServerUpdateFailed(error instanceof Error ? error.message : String(error));
    return null;
  }

  private acceptChoice(choice: UpdateChoice | null, version: string, state: UpdateState): UpdateChoice | null {
    if (choice === 'apply') {
      this.deps.saveState({ ...state, skippedVersion: undefined });
      this.deps.installWhenIdle(version);
    }
    if (choice === 'skip') this.deps.saveState({ ...state, skippedVersion: version });
    return choice;
  }
}
