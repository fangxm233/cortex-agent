import { describe, expect, it } from 'vitest';
import type { AuthAccountStatus, ConfigAgentEntry, ConfigModels, EngineSelection, ModelCatalogSnapshot } from '@cortex-agent/ui-contract';
import { modelKey } from '@/lib/model-selection';
import {
  agentChange, agentChipParts, agentRowSub, buildAgentOptions, buildFavoriteOptions,
  buildConnectionOptions, buildModelOptions, buildThinkingOptions, connectionChange, defaultConnectionLabel, groupModelOptions,
  hasAgentChoice, modelChange, selectionChipParts, selectionRootRows, thinkingChange,
} from './selection-menu';

const current: EngineSelection = { backend: 'claude', provider: null, model: 'claude-opus-5', thinking: 'high', connection: 'subscription' };
const sonnet: EngineSelection = { ...current, model: 'claude-sonnet-5', thinking: 'low', connection: 'api' };
const pi: EngineSelection = { backend: 'pi', provider: 'deepseek', model: 'deepseek-v4-flash', thinking: 'xhigh', connection: null };
const models: ConfigModels = {
  default: current,
  favorites: [current, sonnet, pi].map(({ backend, provider, model }) => ({ backend, provider, model })),
  memory: {
    [modelKey(sonnet)]: { thinking: 'low' },
    [modelKey(pi)]: { thinking: 'xhigh' },
  },
};
const catalog: ModelCatalogSnapshot = {
  routes: [
    { endpoint: 'anthropic', backend: 'claude', provider: null, connections: ['subscription', 'api'],
      models: [current.model, sonnet.model], source: 'builtin', modelThinking: {} },
    { endpoint: 'deepseek', backend: 'pi', provider: 'deepseek', connections: [],
      models: [pi.model], source: 'pi', modelThinking: { [pi.model]: ['high', 'xhigh'] } },
    { endpoint: 'other', backend: 'pi', provider: 'other', connections: [],
      models: [pi.model, 'another-model'], source: 'pi', modelThinking: {} },
  ],
  thinkingLevels: { claude: ['low', 'high', 'max'], pi: ['off', 'low', 'high'] }, piPending: false,
};

function options(hasHistory = false, selection = current) {
  return buildModelOptions(catalog, models, selection, { hasHistory });
}

describe('favorite and catalog options', () => {
  it('renders favorites with identity and remembered thinking without a catalog', () => {
    const favorites = buildFavoriteOptions(models, current, { hasHistory: false });
    expect(favorites.map((option) => [option.id, option.backend, option.provider, option.favorite])).toEqual([
      [current.model, 'claude', null, true], [sonnet.model, 'claude', null, true], [pi.model, 'pi', 'deepseek', true],
    ]);
    // Which connection serves a model needs the catalog: without it none is named.
    expect(favorites[1].selection).toEqual({ ...sonnet, connection: null });
    expect(favorites[2].selection).toEqual(pi);
    const withCatalog = buildFavoriteOptions(models, current, { hasHistory: false, catalog });
    expect(withCatalog[1].selection).toEqual({ ...sonnet, connection: 'subscription' });
    expect(favorites[0]).toMatchObject({ active: true, selection: { thinking: null, connection: null } });
  });

  it('returns empty lists while configuration/catalog is unavailable', () => {
    expect(buildFavoriteOptions(null, current, { hasHistory: false })).toEqual([]);
    expect(buildModelOptions(null, models, current, { hasHistory: false })).toEqual([]);
    expect(buildModelOptions(undefined, models, current, { hasHistory: false })).toEqual([]);
  });

  it('matches active and favorite models by provider as well as model id', () => {
    const entries = options(false, pi).filter((option) => option.id === pi.model);
    expect(entries.map(({ provider, active, favorite }) => ({ provider, active, favorite }))).toEqual([
      { provider: 'deepseek', active: true, favorite: true },
      { provider: 'other', active: false, favorite: false },
    ]);
  });

  it('allows catalog models without favorites or configuration', () => {
    const entries = buildModelOptions(catalog, null, current, { hasHistory: false });
    expect(entries).toHaveLength(5);
    expect(entries.every((option) => !option.disabled && !option.favorite && option.disabledReason === null)).toBe(true);
    expect(entries[2].selection).toEqual({ ...pi, thinking: null });
  });

  it('keeps cross-backend rows visible but disabled for live sessions in both lists', () => {
    const lists = [options(true), buildFavoriteOptions(models, current, { hasHistory: true })];
    for (const entries of lists) {
      expect(entries.find((option) => option.id === sonnet.model)).toMatchObject({ disabled: false, disabledReason: null });
      expect(entries.find((option) => option.backend === 'pi')).toMatchObject({ disabled: true, disabledReason: 'cross-backend' });
    }
    expect(options(false).every((option) => !option.disabled)).toBe(true);
  });

  it('allows provider changes inside a live PI session but disables Claude', () => {
    const entries = options(true, pi);
    expect(entries.filter((option) => option.backend === 'pi').every((option) => !option.disabled)).toBe(true);
    expect(entries[0]).toMatchObject({ disabled: true, disabledReason: 'cross-backend' });
  });

  it('groups providers with the current backend first and preserves order inside each group', () => {
    const groups = groupModelOptions(options(false, pi), 'pi');
    expect(groups.map(({ group, backend }) => [group, backend])).toEqual([
      ['deepseek', 'pi'], ['other', 'pi'], ['claude', 'claude'],
    ]);
    expect(groups[1].options.map((option) => option.id)).toEqual([pi.model, 'another-model']);
  });
});

describe('thinking and connection options', () => {
  it('prepends an explicit backend-default thinking choice', () => {
    expect(buildThinkingOptions(catalog, current)).toEqual([
      { level: null, active: false }, { level: 'low', active: false },
      { level: 'high', active: true }, { level: 'max', active: false },
    ]);
    expect(buildThinkingOptions(null, { ...current, thinking: null })).toEqual([{ level: null, active: true }]);
  });

  it('prefers model-specific levels and otherwise uses backend levels', () => {
    expect(buildThinkingOptions(catalog, pi).map((option) => option.level)).toEqual([null, 'high', 'xhigh']);
    expect(buildThinkingOptions(catalog, { ...pi, provider: 'other' }).map((option) => option.level))
      .toEqual([null, 'off', 'low', 'high']);
  });

  it('does not substitute backend levels for an explicitly empty model list', () => {
    const restricted = { ...catalog, routes: [{ ...catalog.routes[0], modelThinking: { [current.model]: [] } }] };
    expect(buildThinkingOptions(restricted, current)).toEqual([{ level: null, active: false }]);
  });

  it('offers the connections serving the model, plus following the default, when there is a choice', () => {
    expect(buildConnectionOptions(catalog, current, 'Default')).toEqual([
      { id: null, label: 'Default', active: false },
      { id: 'subscription', label: 'subscription', active: true },
      { id: 'api', label: 'api', active: false },
    ]);
    expect(buildConnectionOptions(catalog, { ...current, connection: null }, 'Default')[0].active).toBe(true);
    expect(buildConnectionOptions(catalog, pi, 'Default')).toEqual([]);
    expect(buildConnectionOptions(null, current, 'Default')).toEqual([]);
  });

  it('offers no choice for a model only one connection serves', () => {
    const local = { ...catalog, routes: [{ ...catalog.routes[0], models: [...catalog.routes[0].models, 'qwen-coder'],
      connections: ['subscription', 'api', 'qwen'], modelConnections: { 'qwen-coder': ['qwen'] } }] };
    expect(buildConnectionOptions(local, { ...current, model: 'qwen-coder' }, 'Default')).toEqual([]);
    expect(buildConnectionOptions(local, current, 'Default').map((option) => option.id)).toEqual([null, 'subscription', 'api', 'qwen']);
  });

  it('names an account by its label, in the options and on the root row', () => {
    const accounts = { ...catalog, routes: [{ ...catalog.routes[0], connections: ['subscription', 'api', 'school'] }] };
    const names = { school: 'School' };
    const onSchool = { ...current, connection: 'school' };
    expect(buildConnectionOptions(accounts, onSchool, 'Default', names).map((option) => [option.id, option.label, option.active]))
      .toEqual([[null, 'Default', false], ['subscription', 'subscription', false], ['api', 'api', false], ['school', 'School', true]]);
    const copy = { model: 'Model', thinking: 'Thinking', connection: 'Connection' };
    expect(selectionRootRows(onSchool, copy, { hasThinking: false, hasConnections: true, connectionNames: names })[1].value)
      .toBe('School');
  });

  it('offers a PI provider\'s accounts beside its default login, which reads as Default and is stored as none', () => {
    const accounts = { ...catalog, routes: catalog.routes.map((route) => (route.provider === 'deepseek'
      ? { ...route, connections: ['deepseek', 'ds-work'] } : route)) };
    const names = { 'ds-work': 'Work' };
    const rows = (selection: EngineSelection) => buildConnectionOptions(accounts, selection, 'Default', names)
      .map((option) => [option.id, option.label, option.active]);
    expect(rows(pi)).toEqual([[null, 'Default', true], ['ds-work', 'Work', false]]);
    expect(rows({ ...pi, connection: 'deepseek' })).toEqual([[null, 'Default', true], ['ds-work', 'Work', false]]);
    expect(rows({ ...pi, connection: 'ds-work' })).toEqual([[null, 'Default', false], ['ds-work', 'Work', true]]);
    expect(buildConnectionOptions(accounts, { ...pi, provider: 'other' }, 'Default', names)).toEqual([]);
  });

  it('names the connection the Default row runs on for Claude, and nothing more for PI', () => {
    const copy = { withConnection: 'Default ({connection})', plain: 'Default' };
    const accounts = { ...catalog, routes: catalog.routes.map((route) => (route.provider === 'deepseek'
      ? { ...route, connections: ['deepseek', 'ds-work'] } : route)) };
    expect(defaultConnectionLabel(accounts, current, { subscription: 'me@home.com' }, copy)).toBe('Default (me@home.com)');
    expect(defaultConnectionLabel(accounts, pi, {}, copy)).toBe('Default');
    expect(defaultConnectionLabel(null, current, {}, copy)).toBe('Default');
  });
});

describe('complete selection changes', () => {
  it('replaces the selection with the picked model\'s thinking; the connection carries while it serves', () => {
    expect(modelChange(current, options()[1])).toEqual({ selection: { ...sonnet, connection: 'subscription' } });
    expect(modelChange(current, options()[2])).toEqual({ selection: pi });
  });

  it('does nothing for a disabled or already-selected model, even with different thinking', () => {
    expect(modelChange(current, options(true)[2])).toBeNull();
    expect(modelChange(current, options()[0])).toBeNull();
  });

  it('changes thinking including null while retaining all other concrete fields', () => {
    expect(thinkingChange(pi, null)).toEqual({ selection: { ...pi, thinking: null } });
    expect(thinkingChange(pi, 'high')).toEqual({ selection: { ...pi, thinking: 'high' } });
    expect(thinkingChange(pi, 'xhigh')).toBeNull();
    expect(thinkingChange({ ...pi, thinking: null }, null)).toBeNull();
  });

  it('changes only the connection, back to the default included, and ignores repeated picks', () => {
    expect(connectionChange(current, 'api')).toEqual({ selection: { ...current, connection: 'api' } });
    expect(connectionChange(current, null)).toEqual({ selection: { ...current, connection: null } });
    expect(connectionChange(current, 'subscription')).toBeNull();
    expect(connectionChange({ ...current, connection: null }, null)).toBeNull();
  });
});

describe('selection presentation', () => {
  const copy = {
    model: 'Model', thinking: 'Thinking', connection: 'Connection', default: 'Default', connectionDefault: 'Default (subscription)',
  };

  it('uses the concrete model and thinking without override state', () => {
    expect(selectionChipParts(current)).toEqual({ main: 'opus-5', sub: 'high' });
    expect(selectionChipParts({ ...current, model: '', thinking: null })).toEqual({ main: '—', sub: null });
    expect(selectionRootRows({ ...current, thinking: null }, copy, { hasThinking: true, hasConnections: true })).toEqual([
      { key: 'model', label: 'Model', value: current.model },
      { key: 'thinking', label: 'Thinking', value: 'Default' },
      { key: 'connection', label: 'Connection', value: 'subscription' },
    ]);
    expect(selectionRootRows({ ...current, connection: null }, copy, { hasThinking: false, hasConnections: true })[1])
      .toEqual({ key: 'connection', label: 'Connection', value: 'Default (subscription)' });
  });

  it('omits unavailable drill-downs rather than adding follow or clear rows', () => {
    expect(selectionRootRows(current, copy, { hasThinking: false, hasConnections: false }))
      .toEqual([{ key: 'model', label: 'Model', value: current.model }]);
  });
});

describe('independent environment choices', () => {
  const agents: ConfigAgentEntry[] = [{ name: 'main', description: 'Default environment' }, { name: 'research' }];
  const entries = buildAgentOptions(agents, { agentName: 'main' });

  it('has no engine constraint and exposes only environment metadata', () => {
    expect(entries).toEqual([
      { name: 'main', description: 'Default environment', active: true, disabled: false },
      { name: 'research', description: null, active: false, disabled: false },
    ]);
    expect(agentRowSub(entries[0])).toBe('Default environment');
    expect(agentRowSub(entries[1])).toBeNull();
    expect(agentChange(entries, 'main', 'research')).toEqual({ agentName: 'research' });
    expect(agentChange(entries, 'main', null)).toEqual({ agentName: null });
  });

  it('ignores repeated and unknown picks', () => {
    expect(agentChange(entries, 'main', 'main')).toBeNull();
    expect(agentChange(entries, null, null)).toBeNull();
    expect(agentChange(entries, 'main', 'missing')).toBeNull();
  });

  it('labels explicit and default environments without claiming an unknown default', () => {
    expect(agentChipParts(entries, 'research')).toEqual({ name: 'research', description: null, followingDefault: false });
    expect(agentChipParts(entries, null)).toEqual({ name: 'main', description: 'Default environment', followingDefault: true });
    expect(agentChipParts([], null)).toEqual({ name: null, description: null, followingDefault: true });
    expect(agentChipParts(entries, 'missing')).toEqual({ name: 'missing', description: null, followingDefault: false });
  });

  it('only shows a chooser for two or more environments', () => {
    expect(hasAgentChoice([])).toBe(false);
    expect(hasAgentChoice(agents.slice(0, 1))).toBe(false);
    expect(hasAgentChoice(agents)).toBe(true);
  });
});

describe('logins that have to be signed in again', () => {
  const account = (patch: Partial<AuthAccountStatus>): AuthAccountStatus => ({
    backend: 'claude', provider: 'anthropic', connection: null, isDefault: !patch.connection, label: 'Claude', identity: null,
    capabilities: ['oauth'], authType: 'oauth', state: 'logged-in', source: null, expiresAt: null, refreshExpiresAt: null,
    inUse: false, credentials: [], ...patch,
  });
  const expiredLogin: AuthAccountStatus['credentials'] = [{
    authType: 'oauth', state: 'expired', source: 'credentials.json', expiresAt: null, refreshExpiresAt: null, manageable: true,
  }];
  const claudeOn = (connections: string[]): ModelCatalogSnapshot =>
    ({ ...catalog, routes: [{ ...catalog.routes[0], connections }] });
  const rows = (source: ModelCatalogSnapshot, selection: EngineSelection, accounts: AuthAccountStatus[]) =>
    buildConnectionOptions(source, selection, 'Default', {}, accounts)
      .map((option) => [option.id, option.label, option.active, option.login?.connection]);

  it('keeps the choice when an account leaves one Claude login working', () => {
    const school = account({ connection: 'school', label: 'School', state: 'expired' });
    const onSchool = { ...current, connection: 'school' };
    expect(rows(claudeOn(['subscription']), onSchool, [account({}), school])).toEqual([
      [null, 'Default', false, undefined], ['subscription', 'subscription', false, undefined], ['school', 'School', true, 'school'],
    ]);
    expect(buildConnectionOptions(claudeOn(['subscription']), onSchool, 'Default', {}, [account({}), school])[2].login).toEqual({
      backend: 'claude', provider: 'anthropic', authType: 'oauth', connection: 'school',
      providerLabel: 'Claude Code', accountLabel: 'School',
    });
    expect(rows(claudeOn(['subscription']), onSchool, [account({}), { ...school, state: 'logged-out', authType: null }])).toHaveLength(3);
    expect(rows(claudeOn(['subscription']), current, [account({}), { ...school, state: 'logged-in' }])).toEqual([]);
  });

  it('lists the default Claude login when it was refused, not when the host never had one', () => {
    const refused = account({ credentials: expiredLogin, state: 'expired' });
    expect(rows(claudeOn(['school']), current, [refused])).toEqual([
      [null, 'Default', false, undefined], ['school', 'school', false, undefined], ['subscription', 'subscription', true, null],
    ]);
    expect(rows(claudeOn(['school']), current, [account({ state: 'logged-out' })])).toEqual([]);
    expect(rows({ ...catalog, routes: [] }, current, [refused])).toHaveLength(2);
  });

  it('marks a Codex login where it is, the default one on the Default row', () => {
    const codex: EngineSelection = { ...pi, provider: 'openai-codex', model: 'gpt-5' };
    const route = { ...catalog.routes[1], provider: 'openai-codex', connections: ['openai-codex', 'team'] };
    const team = account({ backend: 'pi', provider: 'openai-codex', connection: 'team', label: 'Team', state: 'expired' });
    const own = account({ backend: 'pi', provider: 'openai-codex', label: 'Codex', state: 'expired', credentials: expiredLogin });
    expect(rows({ ...catalog, routes: [route] }, codex, [team])).toEqual([[null, 'Default', true, undefined], ['team', 'Team', false, 'team']]);
    expect(rows({ ...catalog, routes: [{ ...route, connections: ['openai-codex'] }] }, codex, [own])).toEqual([[null, 'Default', true, null]]);
    expect(rows({ ...catalog, routes: [route] }, { ...codex, provider: 'deepseek' }, [team])).toEqual([]);
  });

  it('is not offered for a model that only another endpoint serves', () => {
    const local = { ...catalog, routes: [{ ...catalog.routes[0], connections: ['subscription', 'qwen'], modelConnections: { 'qwen-coder': ['qwen'] } }] };
    const school = account({ connection: 'school', label: 'School', state: 'expired' });
    expect(rows(local, { ...current, model: 'qwen-coder' }, [school])).toEqual([]);
  });
});
