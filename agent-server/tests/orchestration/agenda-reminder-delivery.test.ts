import { describe, expect, test } from 'vitest';
import type { AgendaReminderFired, AgendaSettings, AgendaDatedItem } from '../../src/core/types/agenda.js';
import { setLocale } from '../../src/core/i18n.js';
import { createAgendaReminderDelivery, type AgendaDeliveryDeps } from '../../src/orchestration/agenda-reminder-delivery.js';
import { buildDeliveryMessage } from '../../src/orchestration/session-gateway.js';
import { deliveryPurpose } from '../../src/orchestration/deferred-delivery.js';
import { runQuotaPurpose } from '../../src/domain/runs/fallback.js';

const anchorAt = Date.parse('2026-12-05T11:59:00Z');
const fired: AgendaReminderFired = {
  id: `ag_abc12345@2026-12-04:${anchorAt}:1440`, itemId: 'ag_abc12345', occurrence: '2026-12-04', kind: 'task',
  title: 'RSS submission', timezone: 'Etc/GMT+12', start: '2026-12-04T23:59', anchorAt,
  firedAt: anchorAt - 1440 * 60_000, minutesBefore: 1440, projectId: 'nimbus',
};

const settings = (imReminders: boolean): AgendaSettings => ({
  defaultTimezone: 'UTC', defaultReminders: { event: [15], task: [1440] }, imReminders,
});

const item = (over: Partial<AgendaDatedItem> = {}) => ({ id: 'ag_abc12345', wake: { sessionId: 's-1' }, ...over }) as AgendaDatedItem;

function harness(channels: Record<string, string>) {
  const posts: string[] = [];
  const wakes: Array<{ channel: string; text: string; deliveryId: string }> = [];
  const deps: AgendaDeliveryDeps = {
    postAdmin: async (text) => { posts.push(text); },
    channelFor: async (id) => channels[id] ?? null,
    wake: async (channel, text, deliveryId) => { wakes.push({ channel, text, deliveryId }); },
  };
  return { deliver: createAgendaReminderDelivery(deps), posts, wakes };
}

describe('agenda reminder delivery', () => {
  test('posts to the admin DM and wakes the named session', async () => {
    setLocale('en');
    const h = harness({ 's-1': 'web:s-1' });
    await h.deliver(fired, item(), settings(true));
    const text = '[Agenda reminder] RSS submission: Due in 1 day · Dec 5 11:59 (Dec 4 23:59 AoE). Project: nimbus. Item ag_abc12345@2026-12-04.';
    expect(h.posts).toEqual([text]);
    expect(h.wakes).toEqual([{ channel: 'web:s-1', text, deliveryId: `agenda:${fired.id}` }]);
  });

  test('IM off and no wake: nothing besides the bus', async () => {
    const h = harness({});
    await h.deliver(fired, item({ wake: undefined }), settings(false));
    expect(h.posts).toEqual([]);
    expect(h.wakes).toEqual([]);
  });

  test('a wake session that no longer exists is skipped without failing the IM post', async () => {
    const h = harness({});
    await h.deliver(fired, item(), settings(true));
    expect(h.posts).toHaveLength(1);
    expect(h.wakes).toEqual([]);
  });

  test('localized in the server locale', async () => {
    setLocale('zh');
    const h = harness({});
    await h.deliver({ ...fired, minutesBefore: 90 }, item({ wake: undefined }), settings(true));
    expect(h.posts[0]).toBe('[日程提醒] RSS submission：还有 1 小时 30 分钟截止 · 11:59（23:59 AoE）。项目：nimbus。条目 ag_abc12345@2026-12-04。');
    setLocale('en');
  });
});

describe('reminder origin', () => {
  test('is automatic: held by quota pauses, never mistaken for a person', () => {
    const message = buildDeliveryMessage({ channel: 'web:s-1', text: 'x', origin: 'reminder' });
    expect(message.systemOrigin).toBe('reminder');
    expect(deliveryPurpose(message)).toBe('automatic');
    expect(runQuotaPurpose({ trigger: 'reminder' })).toBe('automatic');
  });
});
