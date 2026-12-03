import { describe, expect, it } from 'vitest';
import type { QuotaGateAccountInfo, QuotaGateWindow, QuotaHeldSession, SystemQuotaGate } from '@cortex-agent/ui-contract';
import { buildRateLimitView } from './rate-limit-vm';

const NOW = 1_800_000_000;

function window(fields: Partial<QuotaGateWindow> & Pick<QuotaGateWindow, 'type'>): QuotaGateWindow {
  return {
    utilization: 0.5, resetsAt: NOW + 3600, observedAt: NOW * 1000, pauseAt: 0.9, stopAt: null, enabled: true,
    policySource: 'default', state: 'ok', pauseEta: null, stopEta: null, ratePerHour: null, rateBasis: null, ...fields,
  };
}

function account(fields: Partial<QuotaGateAccountInfo>): QuotaGateAccountInfo {
  return {
    provider: 'anthropic', route: 'subscription', key: 'anthropic::subscription', state: 'ok', windows: [],
    releasedUntil: null, blockedUntil: null, displayName: 'Anthropic', heldSessions: 0, heldReports: 0, ...fields,
  };
}

function held(fields: Partial<QuotaHeldSession>): QuotaHeldSession {
  return {
    sessionId: 's1', channel: 'web:s1', label: 'Experiment', projectId: 'p1', key: 'anthropic::subscription',
    reports: 0, oldestAt: null, origins: [], resume: false, unsent: 0, ...fields,
  };
}

function gate(accounts: QuotaGateAccountInfo[], rows: QuotaHeldSession[] = []): SystemQuotaGate {
  return { accounts, held: rows };
}

describe('buildRateLimitView', () => {
  it('stays hidden while every account is clear and nothing is held', () => {
    expect(buildRateLimitView(gate([account({ windows: [window({ type: 'five_hour' })] })]), NOW, 'en')).toBeNull();
  });

  it('names the blocking window, its countdown and the held work', () => {
    const vm = buildRateLimitView(gate([account({
      state: 'paused', blockedUntil: NOW + 9 * 3600, heldSessions: 1, heldReports: 3,
      windows: [window({ type: 'seven_day', utilization: 0.97, pauseAt: 0.95, state: 'paused', resetsAt: NOW + 9 * 3600, policySource: 'account' })],
    })], [held({ reports: 3, oldestAt: (NOW - 7200) * 1000 })]), NOW, 'en');
    expect(vm?.label).toBe('Anthropic · 7 days 97% · 9h · 3 held');
    expect(vm?.tone).toBe('waiting');
    expect(vm?.accounts[0]).toMatchObject({ canRelease: true, canRestore: false, countdown: '9h' });
    expect(vm?.accounts[0].windows[0]).toMatchObject({ policyLabel: 'pause 95% · account setting', pausePercent: 95 });
    expect(vm?.accounts[0].releaseUntilLabel).toMatch(/^Release until /);
    expect(vm?.held[0]).toMatchObject({ title: 'Experiment', accountName: 'Anthropic', summary: '3 reports · oldest 2h' });
  });

  it('shows a near-limit account quietly, with the time it reaches its pause line', () => {
    const vm = buildRateLimitView(gate([account({
      state: 'near', windows: [window({ type: 'five_hour', utilization: 0.86, state: 'near', pauseEta: NOW + 1200, stopAt: 0.97 })],
    })]), NOW, 'en');
    expect(vm?.tone).toBe('quiet');
    expect(vm?.label).toBe('Anthropic near pause · 5 hours 86%');
    expect(vm?.accounts[0].windows[0].policyLabel).toBe('pause 90% · stop 97% · default');
    expect(vm?.accounts[0].windows[0].etaLabel).toMatch(/^at the last hour's rate, reaches pause around/);
  });

  it('says a weekly forecast projects the period average', () => {
    const vm = buildRateLimitView(gate([account({
      state: 'near', windows: [window({ type: 'seven_day', utilization: 0.9, pauseAt: 0.95, state: 'near', pauseEta: NOW + 86400, rateBasis: 'period' })],
    })]), NOW, 'zh');
    expect(vm?.accounts[0].windows[0].etaLabel).toMatch(/^按本周期平均速度，约 .+ 到暂停线$/);
  });

  it('offers to take a release back, and offers nothing to release on an exhausted account', () => {
    const vm = buildRateLimitView(gate([
      account({ state: 'released', releasedUntil: NOW + 600, windows: [window({ type: 'five_hour', state: 'paused', utilization: 0.92 })] }),
      account({ route: 'school', key: 'anthropic::school', displayName: 'Anthropic (school)', state: 'exhausted',
        blockedUntil: NOW + 60, windows: [window({ type: 'five_hour', state: 'exhausted', utilization: 1 })] }),
    ]), NOW, 'en');
    const [exhausted, released] = vm!.accounts;
    expect(exhausted).toMatchObject({ state: 'exhausted', canRelease: false, canRestore: false });
    expect(released).toMatchObject({ state: 'released', canRestore: true, canRelease: false });
    expect(released.releasedUntilLabel).toMatch(/^released until /);
  });

  it('counts several blocked accounts in one line', () => {
    const vm = buildRateLimitView(gate([
      account({ state: 'paused', blockedUntil: NOW + 3600, windows: [window({ type: 'five_hour', state: 'paused', utilization: 0.95 })] }),
      account({ route: 'school', key: 'anthropic::school', state: 'stopping', blockedUntil: NOW + 600,
        windows: [window({ type: 'five_hour', state: 'stopping', utilization: 0.98 })] }),
    ]), NOW, 'en');
    expect(vm?.label).toBe('2 connections limited · first 10m');
  });
});
