import { describe, expect, it } from 'vitest';
import { sessionStatsView, type SessionStatsCopy } from './session-stats';

const COPY: SessionStatsCopy = {
  scope: 'session', turnsUnit: 'turns', runsUnit: 'runs', runsLabel: 'Runs', turnsLabel: 'Agent turns',
  activeLabel: 'Active time', spanLabel: 'Open since', costLabel: 'Total cost', subagentLabel: 'Of which subagents',
  cacheLabel: 'Last request cache',
};
const TOTALS = { runs: 3, turns: 40, activeMs: 600_000, costUsd: 1.5, subagentCostUsd: null } as never;

describe('sessionStatsView cache row', () => {
  it('lists the latest request after the totals when one is on record', () => {
    const rows = sessionStatsView(TOTALS, null, COPY, 'en', 'Hit 99% · read 234k / write 1.2k · turn · 3m ago')!.rows;
    expect(rows.at(-1)).toEqual({ key: 'cache', label: 'Last request cache', value: 'Hit 99% · read 234k / write 1.2k · turn · 3m ago' });
  });

  it('leaves it out without a request', () => {
    expect(sessionStatsView(TOTALS, null, COPY, 'en')!.rows.map((row) => row.key)).not.toContain('cache');
  });
});
