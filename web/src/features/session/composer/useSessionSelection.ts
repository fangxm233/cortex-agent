import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { EngineSelection } from '@cortex-agent/ui-contract';
import { useTRPC } from '@/lib/trpc';
import { hasRoute, selectionForModel } from '@/lib/model-selection';
import { useConnectionNames } from '@/lib/useConnectionNames';
import { useToastOptional } from '@/design';
import { fmt, useVocab } from '@/i18n';
import { useOptionalLoginFlow } from '@/features/auth/LoginFlowProvider';
import type { LoginFlowTarget } from '@/features/auth/useLoginFlowController';
import {
  agentChange, buildAgentOptions, buildConnectionOptions, buildModelOptions, buildFavoriteOptions,
  buildThinkingOptions, defaultConnectionLabel, connectionChange, groupModelOptions, selectionRootRows, thinkingChange,
  type ConnectionLogin, type ConnectionOption, type ModelOption, type SelectionPane,
} from '@/features/session/list/selection-menu';
import {
  resolveTransitionAgent, resolveTransitionSelection,
  type DraftSelection, type PendingCreatedSession, type SelectionChange,
} from '@/features/session/state/selected-session';
import { invalidateSessionLists } from '@/features/projects/session-list-refresh';

export interface SessionSelectionInput {
  sessionId: string;
  currentSelection: EngineSelection | null | undefined;
  currentAgent?: string | null;
  hasHistory: boolean;
  isDraft: boolean;
  draftSelection: DraftSelection;
  setDraftSelection: (change: SelectionChange) => void;
  pendingCreatedSession: PendingCreatedSession | null;
}

function usePickerState() {
  const [open, setOpenState] = useState(false);
  const [agentOpen, setAgentOpenState] = useState(false);
  const [pane, setPane] = useState<SelectionPane>('root');
  const setOpen = (next: boolean): void => {
    setOpenState(next);
    if (!next) setPane('root');
    if (next) setAgentOpenState(false);
  };
  const setAgentOpen = (next: boolean): void => {
    setAgentOpenState(next);
    if (next) setOpen(false);
  };
  return { open, setOpen, agentOpen, setAgentOpen, pane, setPane };
}

function useSelectionMutations() {
  const L = useVocab();
  const toasts = useToastOptional();
  const trpc = useTRPC();
  const client = useQueryClient();
  const onError = (error: { message: string }) => {
    toasts?.toast({ title: L.chatSelectionFailed, description: error.message, tone: 'failed' });
  };
  const refreshConfig = () => { void client.invalidateQueries(trpc.config.get.queryFilter()); };
  const refreshSessions = () => {
    void invalidateSessionLists(client, trpc);
    // Another model, login or agent may no longer read the session's prompt cache.
    void client.invalidateQueries(trpc.sessions.cacheHeat.queryFilter());
    refreshConfig();
  };
  return {
    engine: useMutation(trpc.sessions.setSelection.mutationOptions({ onSuccess: refreshSessions, onError })),
    agent: useMutation(trpc.sessions.setAgent.mutationOptions({ onSuccess: refreshSessions, onError })),
    add: useMutation(trpc.models.favorites.add.mutationOptions({ onSuccess: refreshConfig, onError })),
    remove: useMutation(trpc.models.favorites.remove.mutationOptions({ onSuccess: refreshConfig, onError })),
    onError,
  };
}

function useApplySelection(input: SessionSelectionInput, mutations: ReturnType<typeof useSelectionMutations>) {
  return (change: SelectionChange | null, onApplied?: () => void): void => {
    if (!change) return;
    if (input.isDraft) { input.setDraftSelection(change); onApplied?.(); return; }
    if (!input.sessionId) return;
    const callbacks = onApplied ? { onSuccess: onApplied } : undefined;
    if (change.agentName !== undefined) {
      mutations.agent.mutate({ sessionId: input.sessionId, agentName: change.agentName ?? undefined }, callbacks);
    }
    if (change.selection) mutations.engine.mutate({ sessionId: input.sessionId, selection: change.selection }, callbacks);
  };
}

const EMPTY_ENGINE: EngineSelection = { backend: 'claude', provider: null, model: '', thinking: null, connection: null };

function useSelectionData(input: SessionSelectionInput, open: boolean, L: ReturnType<typeof useVocab>) {
  const trpc = useTRPC();
  const config = useQuery(trpc.config.get.queryOptions({}));
  const catalogQuery = useQuery(trpc.models.catalog.queryOptions({}, { enabled: open }));
  const names = useConnectionNames(L.wbConnectionSubscription, open);
  const authStatus = useQuery(trpc.auth.status.queryOptions({}, { enabled: open }));
  const transition = resolveTransitionSelection(input.currentSelection, input.pendingCreatedSession, input.sessionId);
  const selection = input.isDraft ? input.draftSelection.selection : transition;
  const agentName = (input.isDraft ? input.draftSelection.agentName
    : resolveTransitionAgent(input.currentAgent, input.pendingCreatedSession, input.sessionId)) ?? null;
  return {
    config: config.data, catalogQuery, names, accounts: authStatus.data?.accounts ?? [],
    effective: selection ?? config.data?.models.default ?? EMPTY_ENGINE, agentName,
  };
}

function selectionOptions(data: ReturnType<typeof useSelectionData>, hasHistory: boolean, L: ReturnType<typeof useVocab>) {
  const { effective, agentName } = data;
  const models = data.config?.models ?? null;
  const catalog = data.catalogQuery.data ?? null;
  const agents = data.config?.agents ?? [];
  const thinkingOptions = buildThinkingOptions(catalog, effective);
  const names = data.names[effective.backend];
  const connectionDefault = defaultConnectionLabel(catalog, effective, names, {
    withConnection: L.wbConnectionDefault, plain: L.wbThinkingDefault,
  });
  const connectionOptions = buildConnectionOptions(catalog, effective, connectionDefault, names, data.accounts);
  const lapsed = connectionOptions.find((option) => option.active && option.login);
  const copy = { model: L.wbModel, thinking: L.wbThinking, connection: L.wbConnection, default: L.wbThinkingDefault, connectionDefault };
  return {
    models, catalog, agents, effective, agentName, hasHistory,
    favoriteOptions: buildFavoriteOptions(models, effective, { hasHistory, catalog }),
    modelGroups: groupModelOptions(buildModelOptions(catalog, models, effective, { hasHistory }), effective.backend),
    thinkingOptions, connectionOptions, agentOptions: buildAgentOptions(agents, { agentName }),
    rootRows: selectionRootRows(effective, copy, {
      hasThinking: thinkingOptions.length > 1, hasConnections: connectionOptions.length > 0, connectionNames: names,
      connectionValue: lapsed ? fmt(L.wbConnectionLapsed, { connection: lapsed.label }) : null,
    }),
    modelsReady: !data.catalogQuery.isLoading && !data.catalogQuery.data?.piPending,
    catalogLoading: data.catalogQuery.isLoading,
  };
}

function useModelActions(data: ReturnType<typeof useSelectionData>, mutations: ReturnType<typeof useSelectionMutations>, apply: ReturnType<typeof useApplySelection>) {
  const trpc = useTRPC();
  const client = useQueryClient();
  const pickModel = (option: ModelOption, onApplied?: () => void): void => {
    if (option.disabled || option.active) return;
    const pick = async () => {
      // Only a Claude pick needs the catalog: it tells which connections serve the model.
      const catalog = data.catalogQuery.data
        ?? (option.backend === 'claude' ? await client.fetchQuery(trpc.models.catalog.queryOptions({})) : null);
      const ref = { backend: option.backend, provider: option.provider, model: option.id };
      const selection = selectionForModel(ref, data.config, catalog, data.effective);
      if (hasRoute(selection, catalog)) apply({ selection }, onApplied);
    };
    void pick().catch(mutations.onError);
  };
  const toggleFavorite = (option: ModelOption): void => {
    const mutation = option.favorite ? mutations.remove : mutations.add;
    mutation.mutate({ backend: option.backend, provider: option.provider ?? undefined, model: option.id });
  };
  return { pickModel, pickFavorite: pickModel, toggleFavorite };
}

function loginTarget(login: ConnectionLogin, L: ReturnType<typeof useVocab>): LoginFlowTarget {
  const { providerLabel, accountLabel, ...target } = login;
  const label = accountLabel ? fmt(L.accountsAccountName, { provider: providerLabel, account: accountLabel }) : providerLabel;
  return { ...target, label };
}

export function useSessionSelection(input: SessionSelectionInput) {
  const L = useVocab();
  const picker = usePickerState();
  const data = useSelectionData(input, picker.open, L);
  const mutations = useSelectionMutations();
  const apply = useApplySelection(input, mutations);
  const options = selectionOptions(data, !input.isDraft && input.hasHistory, L);
  const actions = useModelActions(data, mutations, apply);
  const loginFlow = useOptionalLoginFlow();
  return {
    ...picker, ...options, ...actions, apply,
    pickAgent: (name: string | null) => apply(agentChange(options.agentOptions, data.agentName, name)),
    pickThinking: (level: string | null) => apply(thinkingChange(data.effective, level)),
    /** Switches to the connection, or opens its login when it has to be signed in again. */
    pickConnection: (option: ConnectionOption) => {
      if (option.login && loginFlow) {
        picker.setOpen(false);
        loginFlow.openLogin(loginTarget(option.login, L));
      } else apply(connectionChange(data.effective, option.id));
    },
  };
}

export type SessionSelection = ReturnType<typeof useSessionSelection>;
