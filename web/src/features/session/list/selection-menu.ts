import type {
  AuthAccountStatus, AuthType, ConfigAgentEntry, ConfigModels, EngineSelection, ModelCatalogSnapshot, ModelRef,
} from '@cortex-agent/ui-contract';
import { fmt } from '@/i18n/fmt';
import {
  catalogModels, connectionName, defaultConnectionFor, modelKey, modelLabel, selectionForModel, servingConnections,
  type ConnectionNames,
} from '@/lib/model-selection';
import type { SelectionChange } from '@/features/session/state/selected-session';

export type EffectiveSelection = EngineSelection;
/** The id of Claude's default login among its connections. */
const SUBSCRIPTION = 'subscription';
const CLAUDE_LABEL = 'Claude Code';
export interface ModelOption {
  id: string;
  backend: EngineSelection['backend'];
  provider: string | null;
  group: string;
  active: boolean;
  disabled: boolean;
  disabledReason: 'cross-backend' | null;
  favorite: boolean;
  selection: EngineSelection;
}
export interface AgentOption {
  name: string;
  description: string | null;
  active: boolean;
  disabled: boolean;
}
export interface ThinkingOption { level: string | null; active: boolean }
/** A Claude connection the current model can run on; `id: null` follows the default connection. */
export interface ConnectionOption {
  id: string | null;
  label: string;
  active: boolean;
  /** Set when this login has to be signed in again: picking the option opens that login. */
  login?: ConnectionLogin;
}
/** What the login dialog needs to sign a connection in; `connection: null` is the default login. */
export interface ConnectionLogin {
  backend: EngineSelection['backend'];
  provider: string;
  authType: AuthType;
  connection: string | null;
  providerLabel: string;
  /** The account's own name; null on the default login. */
  accountLabel: string | null;
}

function modelOption(
  ref: ModelRef, models: ConfigModels | null, current: EngineSelection,
  hasHistory: boolean, catalog?: ModelCatalogSnapshot | null,
): ModelOption {
  const disabled = hasHistory && ref.backend !== current.backend;
  return {
    id: ref.model, backend: ref.backend, provider: ref.provider,
    group: ref.provider ?? ref.backend, active: modelKey(ref) === modelKey(current),
    disabled, disabledReason: disabled ? 'cross-backend' : null,
    favorite: models?.favorites.some((entry) => modelKey(entry) === modelKey(ref)) ?? false,
    selection: selectionForModel(ref, models ? { models } : null, catalog, current),
  };
}

export function buildFavoriteOptions(
  models: ConfigModels | null, current: EngineSelection,
  opts: { hasHistory: boolean; catalog?: ModelCatalogSnapshot | null },
): ModelOption[] {
  return (models?.favorites ?? []).map((ref) => modelOption(ref, models, current, opts.hasHistory, opts.catalog));
}

export function buildModelOptions(
  catalog: ModelCatalogSnapshot | null | undefined, models: ConfigModels | null,
  current: EngineSelection, opts: { hasHistory: boolean },
): ModelOption[] {
  return catalogModels(catalog).map((ref) => modelOption(ref, models, current, opts.hasHistory, catalog));
}

export function groupModelOptions(options: ModelOption[], currentBackend: string) {
  const groups: Array<{ group: string; backend: string; options: ModelOption[] }> = [];
  for (const option of options) {
    const existing = groups.find((entry) => entry.group === option.group && entry.backend === option.backend);
    if (existing) existing.options.push(option);
    else groups.push({ group: option.group, backend: option.backend, options: [option] });
  }
  return [...groups.filter((g) => g.backend === currentBackend), ...groups.filter((g) => g.backend !== currentBackend)];
}

function routeOf(catalog: ModelCatalogSnapshot | null | undefined, current: EngineSelection) {
  return catalog?.routes.find((route) => route.backend === current.backend && route.provider === current.provider);
}

export function buildThinkingOptions(catalog: ModelCatalogSnapshot | null | undefined, current: EngineSelection): ThinkingOption[] {
  const levels = routeOf(catalog, current)?.modelThinking?.[current.model]
    ?? catalog?.thinkingLevels?.[current.backend] ?? [];
  return [null, ...levels].map((level) => ({ level, active: level === current.thinking }));
}

/** A PI provider's default login is the provider itself, which a selection stores as no connection:
 *  the Default row already stands for it. */
function isDefaultLogin(current: EngineSelection, id: string | null): boolean {
  return id === null || (current.backend === 'pi' && id === current.provider);
}

/** Whether a login has to be signed in again. A signed-out account counts, since it was kept to be
 *  used; a default login counts only when its credential stopped working, because a host may simply
 *  not have one. */
function needsLogin(account: AuthAccountStatus): boolean {
  if (account.connection) return account.state === 'expired' || account.state === 'logged-out';
  return (account.credentials ?? []).some((credential) => credential.authType === 'oauth' && credential.state === 'expired');
}

/** A Claude login serves the Anthropic models and whatever no connection claims. The catalog lists
 *  only connections that work now, so a model with its own list is a login's when it is Claude's. */
function loginServes(catalog: ModelCatalogSnapshot, current: EngineSelection, account: AuthAccountStatus): boolean {
  if (account.backend !== current.backend) return false;
  if (current.backend === 'pi') return account.provider === current.provider;
  return !routeOf(catalog, current)?.modelConnections?.[current.model] || current.model.startsWith('claude');
}

/** The current model's logins that need signing in again, by the id their option has. */
function loginsNeeded(
  catalog: ModelCatalogSnapshot | null | undefined, current: EngineSelection,
  accounts: readonly AuthAccountStatus[],
): Map<string | null, ConnectionLogin> {
  if (!catalog) return new Map();
  const providerLabel = (login: AuthAccountStatus): string => (login.backend === 'claude' ? CLAUDE_LABEL
    : accounts.find((account) => !account.connection && account.backend === 'pi' && account.provider === login.provider)?.label
      ?? login.provider);
  const defaultId = current.backend === 'claude' ? SUBSCRIPTION : null;
  return new Map(accounts.filter((account) => loginServes(catalog, current, account) && needsLogin(account))
    .map((account) => [account.connection ?? defaultId, {
      backend: account.backend, provider: account.provider, connection: account.connection ?? null,
      authType: account.connection ? account.authType ?? account.capabilities[0] ?? 'oauth' : 'oauth',
      providerLabel: providerLabel(account), accountLabel: account.connection ? account.label : null,
    }]));
}

/** Offered when more than one connection serves the current model, or when one of its logins has to
 *  be signed in again: that login stays listed, so the way back in is where it is missed.
 *  `defaultLabel` names the row that follows the default connection; accounts show their label. */
export function buildConnectionOptions(
  catalog: ModelCatalogSnapshot | null | undefined, current: EngineSelection, defaultLabel: string,
  names: ConnectionNames = {}, accounts: readonly AuthAccountStatus[] = [],
): ConnectionOption[] {
  const serving = servingConnections(catalog, current);
  const logins = loginsNeeded(catalog, current, accounts);
  if (serving.length < 2 && logins.size === 0) return [];
  const active = isDefaultLogin(current, current.connection ?? null) ? null : current.connection;
  const listed = [null, ...serving.filter((id) => !isDefaultLogin(current, id))];
  const missing = [...logins.keys()].filter((id) => !listed.includes(id));
  return [...listed, ...missing].map((id) => {
    const login = logins.get(id);
    const label = id === null ? defaultLabel : Object.hasOwn(names, id) ? names[id] : login?.accountLabel ?? id;
    return { id, label, active: id === active, ...(login ? { login } : {}) };
  });
}

/** What the Default row reads. Claude's names the connection it runs on, which can change with the
 *  model; a PI provider's default is always its own login, so it reads plain. */
export function defaultConnectionLabel(
  catalog: ModelCatalogSnapshot | null | undefined, current: EngineSelection, names: ConnectionNames,
  copy: { withConnection: string; plain: string },
): string {
  const fallback = current.backend === 'claude' ? defaultConnectionFor(catalog, current) : null;
  return fallback ? fmt(copy.withConnection, { connection: connectionName(names, fallback) }) : copy.plain;
}

export function hasAgentChoice(agents: readonly unknown[]): boolean { return agents.length > 1; }
export function buildAgentOptions(agents: ConfigAgentEntry[], opts: { agentName: string | null }): AgentOption[] {
  return agents.map((agent) => ({
    name: agent.name, description: agent.description ?? null, active: agent.name === opts.agentName, disabled: false,
  }));
}
export function agentRowSub(option: AgentOption): string | null { return option.description; }
export function agentChipParts(options: AgentOption[], agentName: string | null) {
  const name = agentName ?? options.find((option) => option.name === 'main')?.name ?? null;
  return { name, description: options.find((option) => option.name === name)?.description ?? null, followingDefault: agentName === null };
}
export function selectionChipParts(selection: EngineSelection): { main: string; sub: string | null } {
  return { main: modelLabel(selection) || '—', sub: selection.thinking };
}
export function modelChange(current: EngineSelection, option: ModelOption): SelectionChange | null {
  if (option.disabled || modelKey(current) === modelKey(option.selection)) return null;
  return { selection: option.selection };
}
export function agentChange(options: AgentOption[], agentName: string | null, name: string | null): SelectionChange | null {
  if (name === agentName) return null;
  if (name !== null && !options.some((option) => option.name === name)) return null;
  return { agentName: name };
}
export function thinkingChange(current: EngineSelection, level: string | null): SelectionChange | null {
  return current.thinking === level ? null : { selection: { ...current, thinking: level } };
}
export function connectionChange(current: EngineSelection, connection: string | null): SelectionChange | null {
  return (current.connection ?? null) === connection ? null : { selection: { ...current, connection } };
}
export interface SelectionRootRow { key: 'model' | 'thinking' | 'connection'; label: string; value: string }
export type SelectionPane = 'root' | SelectionRootRow['key'];
export interface SelectionRowCopy {
  model: string;
  thinking: string;
  connection: string;
  default?: string;
  /** What a selection that names no connection shows: the default it runs on. */
  connectionDefault?: string;
}
export function selectionRootRows(
  current: EngineSelection, copy: SelectionRowCopy,
  opts: {
    hasThinking: boolean; hasConnections: boolean; connectionNames?: ConnectionNames;
    /** Shown instead of the connection's name, when there is more to say about it. */
    connectionValue?: string | null;
  },
): SelectionRootRow[] {
  const connection = opts.connectionValue
    ?? (current.connection ? connectionName(opts.connectionNames ?? {}, current.connection) : null);
  return [
    { key: 'model', label: copy.model, value: current.model || '—' },
    ...(opts.hasThinking ? [{ key: 'thinking' as const, label: copy.thinking, value: current.thinking ?? copy.default ?? '—' }] : []),
    ...(opts.hasConnections ? [{
      key: 'connection' as const, label: copy.connection, value: connection ?? copy.connectionDefault ?? '—',
    }] : []),
  ];
}
