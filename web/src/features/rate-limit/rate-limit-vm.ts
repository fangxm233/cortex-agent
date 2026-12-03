import type {
  QuotaAccountState, QuotaGateAccountInfo, QuotaGateWindow, QuotaHeldSession, SystemQuotaGate,
} from '@cortex-agent/ui-contract';
import type { Lang } from '@/i18n';
import { fmt } from '@/i18n/fmt';
import { pickVocab } from '@/i18n/lang';
import type { Vocab } from '@/i18n/vocab';
import { clockOrDate, formatSpanPrecise, relTime } from '@/i18n/time-format';
import { etaCopy, windowLabel } from '@/features/usage/usage-vm';

/** Accounts the banner shows: anything holding or about to hold automatic work, and releases. */
const SHOWN: ReadonlySet<QuotaAccountState> = new Set(['near', 'paused', 'stopping', 'exhausted', 'released', 'outage']);
const BLOCKING: ReadonlySet<QuotaAccountState> = new Set(['paused', 'stopping', 'exhausted', 'outage']);
const RANK: Record<QuotaAccountState, number> = { ok: 0, near: 1, released: 2, paused: 3, stopping: 4, exhausted: 5, outage: 6 };

const STATE_LABEL: Record<Exclude<QuotaAccountState, 'ok'>, keyof Vocab> = {
  near: 'qgStateNear', paused: 'qgStatePaused', stopping: 'qgStateStopping', exhausted: 'qgStateExhausted',
  released: 'qgStateReleased', outage: 'qgStateOutage',
};
const SOURCE_LABEL: Record<QuotaGateWindow['policySource'], keyof Vocab> = {
  account: 'qgSourceAccount', provider: 'qgSourceProvider', default: 'qgSourceDefault',
};

export interface QuotaWindowView {
  key: string;
  label: string;
  utilization: number | null;
  percentLabel: string;
  /** Threshold markers, in percent. */
  pausePercent: number | null;
  stopPercent: number | null;
  state: QuotaGateWindow['state'];
  /** `pause 90% · stop 97% · account setting`, or `not throttled`. */
  policyLabel: string;
  resetLabel: string | null;
  etaLabel: string | null;
}

export interface QuotaAccountView {
  key: string;
  provider: string;
  route: string | null;
  displayName: string;
  state: QuotaAccountState;
  stateLabel: string;
  /** Time until the gate lifts by itself; null without a known reset. */
  countdown: string | null;
  windows: QuotaWindowView[];
  heldSessions: number;
  heldReports: number;
  /** The release button: until the blocking reset, else null (nothing to release). */
  releaseUntilLabel: string | null;
  /** The moment a release ends, and the line that says so. */
  releasedAt: string | null;
  releasedUntilLabel: string | null;
  canRelease: boolean;
  canRestore: boolean;
  canClearOutage: boolean;
}

export interface QuotaHeldView {
  sessionId: string;
  projectId: string | null;
  title: string;
  accountName: string | null;
  summary: string;
}

export interface RateLimitView {
  lang: Lang;
  label: string;
  /** `waiting` while something is held or blocked; `quiet` for near-limit warnings and releases. */
  tone: 'waiting' | 'quiet';
  accounts: QuotaAccountView[];
  held: QuotaHeldView[];
}

function percent(value: number): string {
  return `${Math.round(value * 1000) / 10}%`;
}

function countdown(atSec: number | null, nowSec: number, lang: Lang): string | null {
  if (atSec === null || atSec <= nowSec) return null;
  return formatRateLimitCountdown(atSec - nowSec, lang);
}

/** Rounded up to the minute: `5m / 2h 5m / 3d 4h` · `5分钟 / 2小时5分 / 3天4小时`. */
export function formatRateLimitCountdown(seconds: number, lang: Lang): string {
  return formatSpanPrecise(Math.max(1, Math.ceil(seconds / 60)) * 60_000, lang);
}

function policyLabel(window: QuotaGateWindow, L: Vocab): string {
  if (window.pauseAt === null && window.stopAt === null) return L.qgOff;
  const parts = [
    ...(window.pauseAt === null ? [] : [fmt(L.qgPauseAt, { pct: percent(window.pauseAt) })]),
    ...(window.stopAt === null ? [] : [fmt(L.qgStopAt, { pct: percent(window.stopAt) })]),
  ];
  return [...parts, L[SOURCE_LABEL[window.policySource]]].join(' · ');
}

function etaLabel(window: QuotaGateWindow, nowSec: number, lang: Lang, L: Vocab): string | null {
  const at = (when: number) => clockOrDate(when * 1000, nowSec * 1000, lang);
  if (window.state === 'ok' || window.state === 'near') {
    if (window.pauseEta !== null) return fmt(L[etaCopy(window, 'pause')], { at: at(window.pauseEta) });
  }
  if (window.state !== 'stopping' && window.stopEta !== null) return fmt(L[etaCopy(window, 'stop')], { at: at(window.stopEta) });
  return null;
}

function buildWindow(window: QuotaGateWindow, nowSec: number, lang: Lang): QuotaWindowView {
  const L = pickVocab(lang);
  return {
    key: `${window.type}:${window.label ?? ''}`,
    label: windowLabel(window, lang),
    utilization: window.utilization,
    percentLabel: window.utilization === null ? '—' : percent(window.utilization),
    pausePercent: window.pauseAt === null ? null : window.pauseAt * 100,
    stopPercent: window.stopAt === null ? null : window.stopAt * 100,
    state: window.state,
    policyLabel: policyLabel(window, L),
    resetLabel: window.resetsAt !== null && window.resetsAt > nowSec
      ? fmt(L.rlResetsAt, { at: clockOrDate(window.resetsAt * 1000, nowSec * 1000, lang) }) : null,
    etaLabel: etaLabel(window, nowSec, lang, L),
  };
}

function buildAccount(raw: QuotaGateAccountInfo, nowSec: number, lang: Lang): QuotaAccountView | null {
  if (raw.state === 'ok') return null;
  const L = pickVocab(lang);
  const at = (sec: number) => clockOrDate(sec * 1000, nowSec * 1000, lang);
  const releasable = raw.route !== null && (raw.state === 'paused' || raw.state === 'stopping' || raw.state === 'near');
  const releasedAt = raw.releasedUntil === null ? null : at(raw.releasedUntil);
  return {
    key: raw.key, provider: raw.provider, route: raw.route, displayName: raw.displayName, state: raw.state,
    stateLabel: L[STATE_LABEL[raw.state]],
    countdown: countdown(raw.releasedUntil ?? raw.blockedUntil, nowSec, lang),
    windows: raw.windows.filter((window) => window.utilization !== null || window.state !== 'ok')
      .map((window) => buildWindow(window, nowSec, lang)),
    heldSessions: raw.heldSessions, heldReports: raw.heldReports,
    releaseUntilLabel: releasable && raw.blockedUntil !== null ? fmt(L.qgRelease, { at: at(raw.blockedUntil) }) : null,
    releasedAt, releasedUntilLabel: releasedAt === null ? null : fmt(L.qgReleasedUntil, { at: releasedAt }),
    canRelease: releasable, canRestore: raw.state === 'released', canClearOutage: raw.state === 'outage',
  };
}

function heldSummary(row: QuotaHeldSession, nowSec: number, lang: Lang): string {
  const L = pickVocab(lang);
  return [
    ...(row.reports > 0 ? [fmt(L.qgHeldReports, { n: row.reports })] : []),
    ...(row.resume ? [L.qgHeldResume] : []),
    ...(row.unsent > 0 ? [fmt(L.qgHeldUnsent, { n: row.unsent })] : []),
    ...(row.oldestAt !== null ? [fmt(L.qgHeldOldest, { ago: relTime(row.oldestAt, nowSec * 1000, lang) })] : []),
  ].join(' · ');
}

function buildHeld(row: QuotaHeldSession, names: Map<string, string>, nowSec: number, lang: Lang): QuotaHeldView {
  return {
    sessionId: row.sessionId, projectId: row.projectId, title: row.label || pickVocab(lang).qgUntitled,
    accountName: row.key ? names.get(row.key) ?? null : null, summary: heldSummary(row, nowSec, lang),
  };
}

function worstWindow(account: QuotaAccountView): QuotaWindowView | undefined {
  const order = { ok: 0, near: 1, paused: 2, stopping: 3, exhausted: 4 };
  return [...account.windows].sort((a, b) => order[b.state] - order[a.state] || (b.utilization ?? 0) - (a.utilization ?? 0))[0];
}

function singleLabel(account: QuotaAccountView, lang: Lang): string {
  const L = pickVocab(lang);
  const window = worstWindow(account);
  if (account.state === 'released') return fmt(L.qgBannerReleased, { name: account.displayName, at: account.releasedAt ?? '' });
  if (account.state === 'near' && window) return fmt(L.qgBannerNear, { name: account.displayName, window: window.label, pct: window.percentLabel });
  if (!window) return [account.displayName, account.stateLabel, account.countdown].filter(Boolean).join(' · ');
  return fmt(L.qgBannerWindow, { name: account.displayName, window: window.label, pct: window.percentLabel, countdown: account.countdown ?? account.stateLabel });
}

function bannerLabel(accounts: QuotaAccountView[], heldItems: number, lang: Lang): string {
  const blocking = accounts.filter((account) => BLOCKING.has(account.state));
  const lead = blocking.length > 1
    ? fmt(pickVocab(lang).rlAggregate, { count: blocking.length, countdown: blocking.map((a) => a.countdown).find(Boolean) ?? '—' })
    : singleLabel(blocking[0] ?? accounts[0], lang);
  return heldItems > 0 ? fmt(pickVocab(lang).qgBannerHeld, { label: lead, n: heldItems }) : lead;
}

/** The banner and its details: accounts that hold or are about to hold work, and the held work. */
export function buildRateLimitView(status: SystemQuotaGate | null | undefined, nowSec: number, lang: Lang): RateLimitView | null {
  const accounts = (status?.accounts ?? []).filter((account) => SHOWN.has(account.state))
    .map((account) => buildAccount(account, nowSec, lang))
    .filter((account): account is QuotaAccountView => account !== null)
    .sort((a, b) => RANK[b.state] - RANK[a.state] || a.displayName.localeCompare(b.displayName));
  const names = new Map((status?.accounts ?? []).map((account) => [account.key, account.displayName]));
  const held = (status?.held ?? []).map((row) => buildHeld(row, names, nowSec, lang));
  if (accounts.length === 0 && held.length === 0) return null;
  const heldItems = (status?.held ?? []).reduce((sum, row) => sum + row.reports + (row.resume ? 1 : 0) + row.unsent, 0);
  const label = accounts.length ? bannerLabel(accounts, heldItems, lang) : fmt(pickVocab(lang).qgBannerHeld, { label: pickVocab(lang).qgHeldTitle, n: heldItems });
  const tone = heldItems > 0 || accounts.some((account) => BLOCKING.has(account.state)) ? 'waiting' : 'quiet';
  return { lang, label, tone, accounts, held };
}

/** Release presets offered beside "until the reset": one and three hours. */
export const RELEASE_PRESETS_SEC = [3600, 3 * 3600] as const;

export function releasePresetLabel(seconds: number, lang: Lang): string {
  return formatSpanPrecise(seconds * 1000, lang);
}
