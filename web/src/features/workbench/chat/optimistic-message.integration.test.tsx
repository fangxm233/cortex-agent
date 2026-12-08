import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { LangProvider } from '@/i18n';
import { TRPCClientError } from '@trpc/client';
import { HttpTransportError } from '@/lib/http-transport';
import { ComposerSendFailure } from '../composer/ComposerSendFailure';
import { ComposerAttachmentChip } from '../composer/ComposerAttachmentChip';
import { draftStorageKey, loadDraft, saveDraft } from '@/features/session/composer/composer-draft';
import type { AttachmentMeta } from '@/features/attachments/types';
import type { EngineSelection } from '@cortex-agent/ui-contract';
import type { LiveSessionMessage, PendingUserMessage } from '@/features/session/transcript/transcript-vm';

const DEFAULT_SELECTION: EngineSelection = {
  backend: 'claude', provider: null, model: 'claude-sonnet', thinking: null, connection: 'subscription',
};

const harness = vi.hoisted(() => ({
  transcriptError: false,
  listError: false,
  retryList: vi.fn(),
  retryTranscript: vi.fn(),
  projectId: 'atlas',
  sessions: [] as any[],
  transcripts: {} as Record<string, any>,
  selection: {} as any,
  selectionListeners: new Set<() => void>(),
  sendMutateAsync: vi.fn(),
  createAndSendMutateAsync: vi.fn(),
  sendPending: false,
  createAndSendPending: false,
  selectCreatedSession: vi.fn(),
  invalidateQueries: vi.fn(),
  liveState: {} as any,
  teamEnabled: false,
}));

vi.mock('@tanstack/react-query', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-query')>();
  return {
    ...actual,
    useQuery: (options: any) => {
      if (options.__kind === 'config.get') {
        return {
          data: {
            models: { default: DEFAULT_SELECTION, favorites: [], memory: {} },
            settings: [{ key: 'teamEnabled', value: harness.teamEnabled }],
          },
        };
      }
      // The session window: the shell's session lists select out of it.
      if (options.queryKey?.[0] === 'sessions.window') {
        const cache = { direct: harness.sessions, scheduled: [], counts: {}, fullProjects: [], include: [], depth: {}, complete: true };
        return { data: options.select ? options.select(cache) : cache, isPending: false, isError: harness.listError, refetch: harness.retryList };
      }
      // Direct list carries the harness sessions; the 27a scheduled list and schedule records are
      // empty here (no scheduled runs in these scenarios).
      if (options.__kind === 'sessions.list') {
        return options.input?.origin === 'scheduled'
          ? { data: [], isPending: false, isError: harness.listError, refetch: harness.retryList }
          : { data: harness.sessions, isPending: false, isError: harness.listError, refetch: harness.retryList };
      }
      // The engine picker's catalog: present but empty — these scenarios never open the menu.
      if (options.__kind === 'models.catalog') {
        return { data: { routes: [], thinkingLevels: { claude: [], pi: [] }, piPending: false } };
      }
      if (options.__kind === 'schedules.list') return { data: [], isPending: false };
      if (options.__kind === 'connections.list') return { data: [], isPending: false };
      if (options.__kind === 'auth.status') return { data: undefined, isPending: false };
      // Nothing is waiting on an external signal in these scenarios; the rail then renders nothing.
      if (options.__kind === 'waitpoints.list' || options.__kind === 'monitors.list') return { data: [], isPending: false };
      // The slash palette's skills; these scenarios never open it.
      if (options.__kind === 'skills.session') return { data: [], isPending: false };
      // The `@` path completion; these scenarios never type it.
      if (['fs.list', 'fs.recent', 'machines.list'].includes(options.__kind)) return { data: undefined, isPending: false };
      // The `#` conversation search; these scenarios never type it.
      if (options.__kind === 'sessions.search') return { data: undefined, isPending: false };
      if (options.__kind === 'sessions.transcript') {
        if (harness.transcriptError) return { data: undefined, isError: true, isPending: false, refetch: harness.retryTranscript };
        const sessionId = options.input.sessionId as string;
        if (sessionId && !harness.transcripts[sessionId]) {
          harness.transcripts[sessionId] = emptyTranscript(sessionId);
        }
        return { data: sessionId ? harness.transcripts[sessionId] : undefined, isPending: false };
      }
      throw new Error(`Unexpected query: ${String(options.__kind)}`);
    },
    useMutation: (options: any) => {
      if (options.__kind === 'sessions.send') {
        return { mutateAsync: harness.sendMutateAsync, isPending: harness.sendPending };
      }
      if (options.__kind === 'sessions.createAndSend') {
        return { mutateAsync: harness.createAndSendMutateAsync, isPending: harness.createAndSendPending };
      }
      return { mutate: vi.fn(), isPending: false };
    },
    useQueryClient: () => ({
      invalidateQueries: harness.invalidateQueries,
      getQueryData: (key: unknown[]) => (key[0] === 'sessions.window'
        ? { direct: harness.sessions, scheduled: [], counts: {}, fullProjects: [], include: [], depth: {}, complete: true } : undefined),
      setQueryData: vi.fn(), setQueriesData: vi.fn(), getQueriesData: () => [], ensureQueryData: async () => undefined,
    }),
  };
});

vi.mock('@/lib/trpc', () => ({
  // The transcript hook holds a raw client so it can ask for a delta; the mocked useQuery above
  // never runs its queryFn, so this only has to exist.
  useTRPCClient: () => ({ sessions: { transcript: { query: vi.fn() }, get: { query: vi.fn(async () => null) } } }),
  useTRPC: () => {
    const query = (kind: string) => ({
      queryOptions: (input: unknown) => ({ __kind: kind, input }),
      queryFilter: (input?: unknown) => ({ __kind: kind, input }),
    });
    const mutation = (kind: string) => ({
      mutationOptions: () => ({ __kind: kind }),
    });
    return {
      config: {
        get: query('config.get'),
      },
      connections: { list: query('connections.list') },
      auth: { status: query('auth.status') },
      models: {
        catalog: query('models.catalog'),
        favorites: {
          add: mutation('models.favorites.add'),
          remove: mutation('models.favorites.remove'),
        },
      },
      sessions: {
        list: query('sessions.list'),
        window: { queryKey: () => ['sessions.window'], queryFilter: () => ({ __kind: 'sessions.window' }) },
        get: query('sessions.get'),
        search: query('sessions.search'),
        transcript: query('sessions.transcript'),
        pendingInteraction: query('sessions.pendingInteraction'),
        send: mutation('sessions.send'),
        createAndSend: mutation('sessions.createAndSend'),
        cancel: mutation('sessions.cancel'),
        rewind: mutation('sessions.rewind'),
        resolveUnsent: mutation('sessions.resolveUnsent'),
        setAgent: mutation('sessions.setAgent'),
        setSelection: mutation('sessions.setSelection'),
        setAllowedPaths: mutation('sessions.setAllowedPaths'),
      },
      // The composer's `@` path completion and ＋ path browser.
      fs: {
        list: query('fs.list'),
        recent: { ...query('fs.recent'), queryKey: () => ['fs.recent'] },
        touchRecent: mutation('fs.touchRecent'),
      },
      machines: { list: query('machines.list') },
      schedules: {
        list: query('schedules.list'),
      },
      // The composer's activity strip asks what this session is waiting on.
      waitpoints: {
        list: query('waitpoints.list'),
        cancel: mutation('waitpoints.cancel'),
      },
      monitors: {
        list: query('monitors.list'),
        stop: mutation('monitors.stop'),
      },
      skills: { session: query('skills.session') },
    };
  },
}));

vi.mock('@/features/projects/CurrentProjectProvider', () => ({
  useCurrentProject: () => ({
    currentProjectId: harness.projectId,
    projects: [{ id: harness.projectId }],
    setCurrentProject: vi.fn(),
  }),
}));

vi.mock('@/features/session/state/SelectedSessionProvider', async () => {
  const React = await import('react');
  const publishSelection = (sessionId: string) => {
    harness.selectCreatedSession(sessionId);
    harness.selection = { ...harness.selection, selectedSessionId: sessionId, isDraft: false };
    for (const listener of harness.selectionListeners) listener();
  };
  return {
    useSelectedSession: () => {
      const selection = React.useSyncExternalStore(
        (listener) => {
          harness.selectionListeners.add(listener);
          return () => harness.selectionListeners.delete(listener);
        },
        () => harness.selection,
        () => harness.selection,
      );
      return {
        ...selection,
        setSelectedSession: vi.fn(),
        selectCreatedSession: publishSelection,
        setDraftSelection: vi.fn(),
        prefillDraft: vi.fn(),
      };
    },
  };
});

vi.mock('@/features/session/live/useSessionMessageLiveSync', () => ({
  useSessionMessageLiveSync: () => ({
    ...harness.liveState,
    getMessageSnapshot: () => ({
      liveTail: harness.liveState.liveTail,
      pendingUser: harness.liveState.pendingUser,
    }),
  }),
}));

vi.mock('@/features/session/live/useSessionCompact', () => ({ useSessionCompact: () => ({ compact: vi.fn() }) }));
vi.mock('@/features/session/interaction/useInteractionActions', () => ({ useInteractionActions: () => ({}) }));
vi.mock('@/features/session/live/useMarkSessionRead', () => ({ useMarkSessionRead: () => {} }));
vi.mock('@/features/session/composer/useCacheHeat', () => ({ useCacheHeat: () => null }));
vi.mock('@/features/media/MediaViewer', () => ({ useMediaViewer: () => ({ openMedia: vi.fn() }) }));
vi.mock('@/features/media/DocViewer', () => ({ useDocViewer: () => ({ openDoc: vi.fn() }) }));
vi.mock('./ChatHeader', () => ({ ChatHeader: (props: any) => <div data-chat-header data-title={props.title} data-metadata-session={props.metadataSession} data-parent={props.parent?.title ?? null}>{props.team}{props.board}</div> }));
vi.mock('@/features/board/BoardCapsule', () => ({ DockedBoardCapsule: ({ boardId }: { boardId: string }) => <span data-board-capsule={boardId} /> }));
vi.mock('@/features/agent-browser/useAgentBrowsers', () => ({ useAgentBrowser: () => null }));
vi.mock('@/features/agent-browser/AgentBrowserCapsule', () => ({ DockedAgentBrowserCapsule: () => null }));
vi.mock('@/features/session/composer/ContextUsageControl', () => ({ ContextUsageControl: () => null }));
vi.mock('@/features/workbench/composer/DraftProjectSelector', () => ({ DraftProjectSelector: () => null }));
vi.mock('@/features/session/transcript/MessageStream', async () => {
  const React = await import('react');
  return {
    MessageStream: ({ rows }: { rows: Array<{ kind: string; text?: string }> }) => React.createElement(
      'message-stream',
      null,
      rows.filter((row) => row.kind === 'user').map((row, index) => React.createElement(
        'user-row', { key: `${row.text}-${index}` }, row.text,
      )),
    ),
  };
});

import { CenterChat } from './CenterChat';

const SESSION = {
  sessionId: 's1', projectId: 'atlas', label: null, running: false, backgroundRunning: false,
  contextUsage: null, contextCompactionSupported: false, backendSessionId: null,
  selection: DEFAULT_SELECTION, numTurns: null, costUsd: null,
};

function emptyTranscript(sessionId: string) {
  return { sessionId, turns: [], pendingUserMessages: [] };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function selection(isDraft: boolean) {
  return {
    selectedSessionId: isDraft ? '__new__' : 's1',
    pendingCreatedSession: null,
    isDraft,
    draftSelection: { selection: null, agentName: null },
    draftReloadToken: 0,
  };
}

function emptyLiveState(): {
  liveTail: LiveSessionMessage[];
  streaming: boolean;
  running: boolean;
  backgroundRunning: boolean;
  liveTurns: number | null;
  contextUsage: null;
  streamingText: string | null;
  pendingUser: PendingUserMessage[];
} {
  return {
    liveTail: [], streaming: false, running: false, backgroundRunning: false,
    liveTurns: null, contextUsage: null, streamingText: null, pendingUser: [],
  };
}

function publishLiveState(next: ReturnType<typeof emptyLiveState>): void {
  harness.liveState = next;
}

function mountCenterChat(): ReactTestRenderer {
  let renderer!: ReactTestRenderer;
  act(() => {
    renderer = create(<LangProvider><CenterChat /></LangProvider>);
  });
  return renderer;
}

function typeComposer(renderer: ReactTestRenderer, text: string): void {
  act(() => {
    renderer.root.findByProps({ 'data-composer-input': true }).props.onChange({ target: { value: text } });
  });
}

function clickSend(renderer: ReactTestRenderer): void {
  act(() => {
    renderer.root.findByProps({ 'data-action': 'send' }).props.onClick();
  });
}

function typeAndSend(renderer: ReactTestRenderer, text: string): void {
  typeComposer(renderer, text);
  clickSend(renderer);
}

function renderedUsers(renderer: ReactTestRenderer): string[] {
  return renderer.root.findAllByType('user-row' as any).map((row) => row.children.join(''));
}

describe('desktop chat metadata target', () => {
  it('passes the current stable ID and display title, then disables draft actions', () => {
    harness.sessions = [{ ...SESSION, label: 'Renamed', starred: true }];
    mounted = mountCenterChat();
    const metadata = () => mounted!.root.findByProps({ 'data-chat-header': true }).props['data-metadata-session'];
    expect(metadata()).toEqual({ sessionId: 's1', title: 'Renamed', starred: true, running: false });
    harness.selection = selection(true);
    act(() => mounted!.update(<LangProvider><CenterChat /></LangProvider>));
    expect(metadata()).toBeNull();
  });
  it('shows a short ID without metadata actions for an unresolved selection', () => {
    harness.sessions = [];
    harness.selection = { ...selection(false), selectedSessionId: 'created-session-id' };
    mounted = mountCenterChat();
    expect(mounted.root.findByProps({ 'data-chat-header': true }).props['data-metadata-session']).toBeNull();
    expect(mounted.root.findByProps({ 'data-chat-header': true }).props['data-title']).toBe('created-');
  });
});

describe('desktop chat selection loading', () => {
  it('shows loading rather than an empty conversation before selection resolves', () => {
    harness.sessions = [];
    harness.selection = { ...selection(false), selectedSessionId: null };
    mounted = mountCenterChat();
    expect(mounted.root.findByProps({ 'data-chat-header': true }).props['data-title']).toBe('Loading…');
    expect(mounted.root.findByProps({ role: 'status' }).children).toContain('Loading…');
    expect(mounted.root.findByProps({ 'data-action': 'send' }).props.disabled).toBe(true);
  });

  it('shows list failure with retry rather than opening a draft', () => {
    harness.sessions = [];
    harness.selection = { ...selection(false), selectedSessionId: null };
    harness.listError = true;
    mounted = mountCenterChat();
    expect(mounted.root.findByProps({ 'data-chat-header': true }).props['data-title']).toBe('Failed to load conversations');
    act(() => mounted!.root.findByProps({ role: 'alert' }).findByType('button').props.onClick());
    expect(harness.retryList).toHaveBeenCalled();
    expect(mounted.root.findByProps({ 'data-action': 'send' }).props.disabled).toBe(true);
  });
});

describe('desktop chat team context', () => {
  const lead = { ...SESSION, teamLeadId: null, workerName: null };
  const worker = { ...SESSION, sessionId: 'w1', teamLeadId: 's1', workerName: 'bench' };
  const capsules = () => mounted!.root.findAll((n) => n.type === 'button' && n.props['data-team-capsule'] !== undefined);
  const parent = () => mounted!.root.findByProps({ 'data-chat-header': true }).props['data-parent'];

  it('shows no team capsule or breadcrumb with team mode off, even for a lead with workers', () => {
    harness.sessions = [lead, worker];
    mounted = mountCenterChat();
    expect(capsules()).toHaveLength(0);
    harness.selection = { ...selection(false), selectedSessionId: 'w1' };
    act(() => mounted!.update(<LangProvider><CenterChat /></LangProvider>));
    expect(parent()).toBeNull();
  });

  it('shows the team capsule on a lead and the lead breadcrumb on a worker with team mode on', () => {
    harness.teamEnabled = true;
    harness.sessions = [lead, worker];
    mounted = mountCenterChat();
    expect(capsules()).toHaveLength(1);
    expect(parent()).toBeNull();
    harness.selection = { ...selection(false), selectedSessionId: 'w1' };
    act(() => mounted!.update(<LangProvider><CenterChat /></LangProvider>));
    expect(capsules()).toHaveLength(0);
    expect(parent()).toBe('s1');
  });

  it('shows neither for a session without a team', () => {
    harness.teamEnabled = true;
    mounted = mountCenterChat();
    expect(capsules()).toHaveLength(0);
    expect(parent()).toBeNull();
  });
});

describe('desktop chat board capsule', () => {
  const buttons = () => mounted!.root.findAll((n) => n.type === 'span' && n.props['data-board-capsule'] !== undefined);

  it('appears only on a session bound to a board', () => {
    harness.sessions = [{ ...SESSION, boardId: 'b1' }];
    mounted = mountCenterChat();
    expect(buttons().map((n) => n.props['data-board-capsule'])).toEqual(['b1']);
    harness.sessions = [{ ...SESSION, boardId: null }];
    act(() => mounted!.update(<LangProvider><CenterChat /></LangProvider>));
    expect(buttons()).toHaveLength(0);
  });

  it('never appears on a draft', () => {
    harness.sessions = [{ ...SESSION, boardId: 'b1' }];
    harness.selection = selection(true);
    mounted = mountCenterChat();
    expect(buttons()).toHaveLength(0);
  });
});

const restoredAttachment: AttachmentMeta = {
  name: 'notes.txt', path: 'attachments/upload-1/notes.txt', size: 10, mimeType: 'text/plain', type: 'file',
};

function seedAttachmentDraft(isDraft: boolean): string | null {
  const values = new Map<string, string>();
  vi.stubGlobal('window', { localStorage: {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  } });
  harness.selection = selection(isDraft);
  const key = draftStorageKey({ isDraft, sessionId: 's1', projectId: 'atlas' });
  saveDraft(key, { text: 'saved text', attachments: [restoredAttachment], ...(isDraft ? { draftUploadId: 'upload-1' } : {}) });
  return key;
}

let mounted: ReactTestRenderer | null = null;

beforeEach(() => {
  harness.transcriptError = false;
  harness.listError = false;
  harness.retryList.mockReset();
  harness.retryTranscript.mockReset();
  harness.projectId = 'atlas';
  harness.sessions = [SESSION];
  harness.transcripts = { s1: emptyTranscript('s1') };
  harness.selection = selection(false);
  harness.selectionListeners.clear();
  harness.sendMutateAsync.mockReset();
  harness.createAndSendMutateAsync.mockReset();
  harness.sendPending = false;
  harness.createAndSendPending = false;
  harness.selectCreatedSession.mockReset();
  harness.invalidateQueries.mockReset();
  harness.liveState = emptyLiveState();
  harness.teamEnabled = false;
});

afterEach(() => {
  if (mounted) act(() => mounted?.unmount());
  mounted = null;
  vi.unstubAllGlobals();
});

describe('mounted optimistic sender wiring', () => {
  it.each<EngineSelection>([
    { backend: 'claude', provider: null, model: 'claude-opus-5', thinking: null, connection: 'subscription' },
    { backend: 'pi', provider: 'gateway', model: 'deepseek', thinking: 'high', connection: null },
  ])('sends the complete draft selection and independent agent ($backend)', async (engine) => {
    harness.sessions = [];
    harness.selection = { ...selection(true), draftSelection: { selection: engine, agentName: 'research' } };
    harness.createAndSendMutateAsync.mockResolvedValue({ sessionId: 's-new', acceptedAt: '2026-08-01T01:00:00.000Z' });
    mounted = mountCenterChat();

    typeComposer(mounted, 'use this engine');
    await act(async () => { clickSend(mounted!); });

    expect(harness.createAndSendMutateAsync).toHaveBeenCalledOnce();
    expect(harness.createAndSendMutateAsync).toHaveBeenCalledWith({
      projectId: 'atlas', text: 'use this engine', selection: engine, agentName: 'research', draftUploadId: expect.any(String),
    });
    expect(harness.sendMutateAsync).not.toHaveBeenCalled();
    expect(harness.selectCreatedSession).toHaveBeenCalledWith('s-new');
    expect(renderedUsers(mounted)).toEqual(['use this engine']);
  });

  it('centers an untouched New Session, then moves and shows running for its first optimistic send', async () => {
    const gate = deferred<{ sessionId: string; acceptedAt: string }>();
    harness.sessions = [];
    harness.selection = selection(true);
    harness.createAndSendMutateAsync.mockReturnValue(gate.promise);
    mounted = mountCenterChat();

    expect(mounted.root.findByProps({ 'data-chat-phase': 'pre-start' })).toBeTruthy();
    expect(mounted.root.findAllByProps({ 'data-composer-status-line': 'true' })).toHaveLength(0);

    expect(mounted.root.findByProps({ 'data-chat-header': true }).props['data-title']).toBe('New conversation');
    typeAndSend(mounted, 'start here');
    expect(harness.createAndSendMutateAsync).toHaveBeenCalledWith({ projectId: 'atlas', text: 'start here', draftUploadId: expect.any(String) });

    expect(mounted.root.findByProps({ 'data-chat-phase': 'active' })).toBeTruthy();
    expect(renderedUsers(mounted)).toEqual(['start here']);
    expect(JSON.stringify(mounted.toJSON())).toContain('Running');

    await act(async () => {
      gate.reject(new Error('offline'));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mounted.root.findByProps({ 'data-chat-phase': 'pre-start' })).toBeTruthy();
    expect(mounted.root.findAllByProps({ 'data-composer-status-line': 'true' })).toHaveLength(0);
  });

  it('renders an existing-session send before settlement and trusts pending authority before rejection', async () => {
    const gate = deferred<{ accepted: boolean }>();
    harness.sendMutateAsync.mockReturnValue(gate.promise);
    mounted = mountCenterChat();

    typeAndSend(mounted, 'accepted before HTTP failure');

    expect(harness.sendMutateAsync).toHaveBeenCalledOnce();
    expect(renderedUsers(mounted)).toEqual(['accepted before HTTP failure']);
    expect(mounted.root.findByProps({ 'data-composer-input': true }).props.value).toBe('');

    await act(async () => {
      harness.liveState = {
        ...emptyLiveState(),
        pendingUser: [{
          id: 'pin-1', text: 'accepted before HTTP failure', ts: new Date().toISOString(),
        }],
      };
      gate.reject(new Error('late HTTP failure'));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(renderedUsers(mounted)).toEqual(['accepted before HTTP failure']);
    expect(JSON.stringify(mounted.toJSON())).not.toContain('data-send-error');
    expect(mounted.root.findByProps({ 'data-composer-input': true }).props.value).toBe('');
  });

  it.each([
    new Error('offline'),
    TRPCClientError.from(new HttpTransportError('connection', { status: 502 })),
  ])('restores the mounted composer and retains an unconfirmed error: %s', async (error) => {
    const gate = deferred<{ accepted: boolean }>();
    harness.sendMutateAsync.mockReturnValue(gate.promise);
    mounted = mountCenterChat();

    typeAndSend(mounted, 'restore this send');
    expect(renderedUsers(mounted)).toEqual(['restore this send']);
    expect(mounted.root.findByProps({ 'data-composer-input': true }).props.value).toBe('');

    await act(async () => {
      gate.reject(error);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(renderedUsers(mounted)).toEqual([]);
    expect(mounted.root.findByProps({ 'data-composer-input': true }).props.value).toBe('restore this send');
    expect(JSON.stringify(mounted.toJSON())).toContain('data-send-error');
    expect(JSON.stringify(mounted.toJSON())).toContain(error.message);
    expect(mounted.root.findByType(ComposerSendFailure).props.error).toBe(error);
    expect(harness.sendMutateAsync).toHaveBeenCalledOnce();
  });

  it.each([false, true])('restores attachments and pending edits without resending (draft=%s)', async (isDraft) => {
    const key = seedAttachmentDraft(isDraft);
    const gate = deferred<never>();
    const mutate = isDraft ? harness.createAndSendMutateAsync : harness.sendMutateAsync;
    mutate.mockReturnValue(gate.promise);
    const error = TRPCClientError.from(new HttpTransportError('connection', { status: 502 }));
    mounted = mountCenterChat();
    clickSend(mounted);
    expect(mounted.root.findAllByType(ComposerAttachmentChip)).toHaveLength(0);
    expect(loadDraft(key)).toBeNull();
    typeComposer(mounted, 'pending edit');
    await act(async () => { gate.reject(error); await Promise.resolve(); });
    expect(renderedUsers(mounted)).toEqual([]);
    expect(mounted.root.findByType(ComposerSendFailure).props.error).toBe(error);
    expect(mounted.root.findByProps({ 'data-composer-input': true }).props.value).toBe('saved text\npending edit');
    expect(mounted.root.findByType(ComposerAttachmentChip).props.attachment.meta).toEqual(restoredAttachment);
    expect(loadDraft(key)).toEqual({
      text: 'saved text\npending edit', attachments: [restoredAttachment], ...(isDraft ? { draftUploadId: 'upload-1' } : {}),
    });
    expect(mutate).toHaveBeenCalledOnce();
    mutate.mockResolvedValue({ accepted: true, acceptedAt: new Date().toISOString(), ...(isDraft ? { sessionId: 's2' } : {}) });
    await act(async () => { clickSend(mounted!); await Promise.resolve(); });
    expect(mutate).toHaveBeenCalledTimes(2);
    expect(mutate.mock.calls[1][0]).toMatchObject({ text: 'saved text\npending edit', attachments: [restoredAttachment] });
    expect(mounted.root.findAllByType(ComposerSendFailure)).toHaveLength(0);
  });

  it('keeps a create-and-send row through deferred promotion, ordinary live, and transcript authority', async () => {
    const acceptedAt = '2026-08-01T01:00:00.000Z';
    const gate = deferred<{ sessionId: string; acceptedAt: string }>();
    harness.sessions = [];
    harness.selection = selection(true);
    harness.createAndSendMutateAsync.mockReturnValue(gate.promise);
    mounted = mountCenterChat();

    typeAndSend(mounted, 'new conversation');

    expect(harness.createAndSendMutateAsync).toHaveBeenCalledOnce();
    expect(renderedUsers(mounted)).toEqual(['new conversation']);

    await act(async () => {
      gate.resolve({ sessionId: 's-new', acceptedAt });
      await gate.promise;
      await Promise.resolve();
    });

    expect(harness.selectCreatedSession).toHaveBeenCalledWith('s-new');
    expect(renderedUsers(mounted)).toEqual(['new conversation']);

    const committedTs = '2026-08-01T01:00:01.000Z';
    act(() => {
      publishLiveState({
        ...emptyLiveState(),
        liveTail: [{ sessionId: 's-new', role: 'user', text: 'new conversation', ts: committedTs }],
      });
      mounted?.update(<LangProvider><CenterChat /></LangProvider>);
    });
    expect(renderedUsers(mounted)).toEqual(['new conversation']);

    harness.transcripts['s-new'] = {
      sessionId: 's-new', pendingUserMessages: [],
      turns: [{
        turnIndex: 0,
        messages: [{
          type: 'user', text: 'new conversation', toolName: null, toolInput: null,
          ts: committedTs, elapsedMs: null,
        }],
      }],
    };
    act(() => {
      mounted?.update(<LangProvider><CenterChat /></LangProvider>);
    });

    expect(renderedUsers(mounted)).toEqual(['new conversation']);
  });

  it('blocks a second existing-session click while the first send is pending', async () => {
    const gate = deferred<{ accepted: boolean }>();
    harness.sendMutateAsync.mockReturnValue(gate.promise);
    mounted = mountCenterChat();

    typeAndSend(mounted, 'first existing message');
    harness.sendPending = true;
    act(() => mounted?.update(<LangProvider><CenterChat /></LangProvider>));
    typeComposer(mounted, 'second existing message');

    const sendControl = mounted.root.findByProps({ 'data-action': 'send' });
    expect(sendControl.props.disabled).toBe(true);
    clickSend(mounted);

    expect(harness.sendMutateAsync).toHaveBeenCalledOnce();
    expect(mounted.root.findByProps({ 'data-composer-input': true }).props.value).toBe('second existing message');

    await act(async () => {
      gate.resolve({ accepted: true });
      await gate.promise;
    });
  });

  it('blocks a second draft click while create-and-send is pending', async () => {
    const gate = deferred<{ sessionId: string }>();
    harness.sessions = [];
    harness.selection = selection(true);
    harness.createAndSendMutateAsync.mockReturnValue(gate.promise);
    mounted = mountCenterChat();

    typeAndSend(mounted, 'first draft message');
    harness.createAndSendPending = true;
    act(() => mounted?.update(<LangProvider><CenterChat /></LangProvider>));
    typeComposer(mounted, 'second draft message');

    const sendControl = mounted.root.findByProps({ 'data-action': 'send' });
    expect(sendControl.props.disabled).toBe(true);
    clickSend(mounted);

    expect(harness.createAndSendMutateAsync).toHaveBeenCalledOnce();
    expect(harness.sendMutateAsync).not.toHaveBeenCalled();
    expect(mounted.root.findByProps({ 'data-composer-input': true }).props.value).toBe('second draft message');

    await act(async () => {
      gate.resolve({ sessionId: 's-new' });
      await gate.promise;
    });
  });

  it('allows an intentional running-turn send when no mutation is pending', () => {
    harness.sessions = [{ ...SESSION, running: true }];
    harness.sendMutateAsync.mockResolvedValue({ accepted: true });
    mounted = mountCenterChat();

    typeComposer(mounted, 'inject into running turn');
    const sendControl = mounted.root.findByProps({ 'data-action': 'send' });
    expect(sendControl.props.disabled).toBe(false);
    clickSend(mounted);

    expect(harness.sendMutateAsync).toHaveBeenCalledOnce();
  });
});


it('shows a retry action instead of an empty desktop transcript after loading fails', () => {
  harness.transcriptError = true;
  mounted = mountCenterChat();
  const alert = mounted.root.findByProps({ role: 'alert' });
  expect(alert.children).toContain('Could not load messages');
  act(() => alert.findByType('button').props.onClick());
  expect(harness.retryTranscript).toHaveBeenCalledOnce();
});
