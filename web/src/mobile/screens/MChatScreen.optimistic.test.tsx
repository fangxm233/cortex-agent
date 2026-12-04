import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { LangProvider } from '@/i18n';
import type { LiveSessionMessage, PendingUserMessage } from '@/features/session/transcript/transcript-vm';

const ALL_AGENTS = [
  { name: 'main', description: 'the default environment' },
  { name: 'nimbus', description: 'a clean room' },
];

const harness = vi.hoisted(() => ({
  projectId: 'atlas',
  routeParam: 's1' as string,
  // What the HOST declares: the environment capsule exists only where there is a choice.
  agents: [] as Array<{ name: string; description?: string }>,
  sessions: [] as any[],
  transcripts: {} as Record<string, any>,
  sendMutateAsync: vi.fn(),
  createAndSendMutateAsync: vi.fn(),
  cancelMutate: vi.fn(),
  setSelectionMutate: vi.fn(),
  setAgentMutate: vi.fn(),
  compact: vi.fn(),
  sendPending: false,
  createAndSendPending: false,
  navigate: vi.fn(),
  setCurrentProject: vi.fn(),
  invalidateQueries: vi.fn(),
  liveState: {} as any,
  liveSyncArgs: null as any[] | null,
  attachmentItems: [] as any[],
  fsListings: {} as Record<string, unknown>,
  touchRecent: vi.fn(),
  setAllowedPathsMutate: vi.fn(),
}));

vi.mock('@tanstack/react-query', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-query')>();
  return {
    ...actual,
    useQuery: (options: any) => {
      // The session window: the shell's session lists select out of it.
      if (options.queryKey?.[0] === 'sessions.window') {
        const cache = { direct: harness.sessions, scheduled: [], counts: {}, fullProjects: [], include: [], depth: {}, complete: true };
        return { data: options.select ? options.select(cache) : cache, isPending: false };
      }
      if (options.__kind === 'sessions.list') return { data: harness.sessions, isPending: false };
      if (options.__kind === 'fs.list') return { data: harness.fsListings[options.input.path], isPending: false, error: null };
      if (options.__kind === 'sessions.transcript') {
        const sessionId = options.input.sessionId as string;
        return { data: sessionId ? harness.transcripts[sessionId] : undefined, isPending: false };
      }
      if (options.__kind === 'config.get') return {
        data: {
          models: {
            default: { backend: 'claude', provider: null, model: 'opus', thinking: 'high', connection: 'subscription' },
            favorites: [
              { model: 'opus', backend: 'claude', provider: null },
              { model: 'sonnet', backend: 'claude', provider: null },
              { model: 'glm-5', backend: 'pi', provider: 'zai' },
            ],
            memory: { '["claude",null,"sonnet"]': { thinking: null, connection: 'subscription' } },
          },
          agents: harness.agents,
        },
        isPending: false,
      };
      if (options.__kind === 'models.catalog') return {
        data: {
          routes: [
            {
              endpoint: 'anthropic', backend: 'claude', provider: null, connections: ['subscription', 'api'],
              models: ['opus', 'sonnet'], source: 'builtin', modelThinking: {},
            },
            {
              endpoint: 'zai', backend: 'pi', provider: 'zai', connections: [],
              models: ['glm-5'], source: 'pi', modelThinking: {},
            },
          ],
          thinkingLevels: { claude: ['low', 'high'], pi: ['off', 'high'] },
          piPending: false,
        },
        isPending: false,
      };
      return { data: undefined, isPending: false };
    },
    useMutation: (options: any) => {
      if (options.__kind === 'sessions.send') {
        return { mutateAsync: harness.sendMutateAsync, isPending: harness.sendPending };
      }
      if (options.__kind === 'sessions.createAndSend') {
        return { mutateAsync: harness.createAndSendMutateAsync, isPending: harness.createAndSendPending };
      }
      if (options.__kind === 'sessions.cancel') return { mutate: harness.cancelMutate, isPending: false };
      if (options.__kind === 'sessions.setSelection') return { mutate: harness.setSelectionMutate, isPending: false };
      if (options.__kind === 'sessions.setAgent') return { mutate: harness.setAgentMutate, isPending: false };
      if (options.__kind === 'fs.touchRecent') return { mutate: harness.touchRecent, isPending: false };
      if (options.__kind === 'sessions.setAllowedPaths') return { mutate: harness.setAllowedPathsMutate, isPending: false, error: null };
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
    const mutation = (kind: string) => ({ mutationOptions: () => ({ __kind: kind }) });
    return {
      sessions: {
        list: query('sessions.list'),
        window: { queryKey: () => ['sessions.window'], queryFilter: () => ({ __kind: 'sessions.window' }) },
        get: query('sessions.get'),
        search: query('sessions.search'),
        transcript: query('sessions.transcript'),
        send: mutation('sessions.send'),
        createAndSend: mutation('sessions.createAndSend'),
        setSelection: mutation('sessions.setSelection'),
        setAgent: mutation('sessions.setAgent'),
        cancel: mutation('sessions.cancel'),
        rewind: mutation('sessions.rewind'),
        resolveUnsent: mutation('sessions.resolveUnsent'),
        setAllowedPaths: mutation('sessions.setAllowedPaths'),
      },
      // The composer's `@` path completion and ＋ path browser.
      fs: { list: query('fs.list'), recent: { ...query('fs.recent'), queryKey: () => ['fs.recent'] }, touchRecent: mutation('fs.touchRecent') },
      machines: { list: query('machines.list') },
      config: { get: query('config.get') },
      connections: { list: query('connections.list') },
      auth: { status: query('auth.status') },
      models: { catalog: query('models.catalog'), favorites: { add: mutation('models.favorites.add'), remove: mutation('models.favorites.remove') } },
      schedules: { list: query('schedules.list') },
      // The composer's activity strip asks what this session is waiting on.
      waitpoints: { list: query('waitpoints.list'), cancel: mutation('waitpoints.cancel') },
      monitors: { list: query('monitors.list'), stop: mutation('monitors.stop') },
      skills: { session: query('skills.session') },
    };
  },
}));

vi.mock('react-router-dom', () => ({
  useNavigate: () => harness.navigate,
  useParams: () => ({ sessionId: harness.routeParam }),
  useLocation: () => ({ pathname: `/m/session/${harness.routeParam}`, state: null }),
}));

vi.mock('@/features/projects/CurrentProjectProvider', () => ({
  useCurrentProject: () => ({ currentProjectId: harness.projectId, setCurrentProject: harness.setCurrentProject }),
}));

vi.mock('@/features/session/live/useSessionMessageLiveSync', () => ({
  useSessionMessageLiveSync: (...args: any[]) => {
    harness.liveSyncArgs = args;
    return {
      ...harness.liveState,
      getMessageSnapshot: () => ({
        liveTail: harness.liveState.liveTail,
        pendingUser: harness.liveState.pendingUser,
      }),
    };
  },
}));

vi.mock('@/features/session/live/useSessionCompact', () => ({
  useSessionCompact: () => ({
    onCompact: harness.compact,
    pending: false,
    disabled: false,
    status: null,
    error: null,
    disabledReason: null,
  }),
}));
vi.mock('@/features/session/interaction/useInteractionActions', () => ({ useInteractionActions: () => ({}) }));
vi.mock('@/features/session/live/useMarkSessionRead', () => ({ useMarkSessionRead: () => {} }));
vi.mock('@/features/session/composer/useCacheHeat', () => ({ useCacheHeat: () => null }));
vi.mock('@/features/attachments/useAttachmentUploads', () => ({
  useAttachmentUploads: () => ({
    items: harness.attachmentItems,
    completed: harness.attachmentItems.filter((item: any) => item.status === 'done' && item.meta).map((item: any) => item.meta),
    hasNonDone: harness.attachmentItems.some((item: any) => item.status !== 'done'),
    addFiles: vi.fn(), remove: vi.fn(), retry: vi.fn(), replaceRestored: vi.fn(), mergeRestored: vi.fn(), reset: vi.fn(),
  }),
}));
vi.mock('./MChatView', async () => {
  const React = await import('react');
  const { en } = await import('@/i18n');
  // The view's own derivation, so the sheet rows asserted here are the ones it would draw.
  const { selectionView } = await import('./m-chat-selection');
  return {
    MChatView: (props: any) => React.createElement(
      'm-chat-view',
      {
        'data-composer-value': props.composerValue,
        metadataSession: props.metadataSession,
        'data-system-lines': JSON.stringify(props.systemLines ?? []),
        onComposerChange: props.onComposerChange,
        paths: props.paths,
        composerValue: props.composerValue,
        onSend: props.onSend,
        onSlashPick: props.onSlashPick,
        slashSuggestions: props.slashSuggestions,
        'data-todo-count': props.todos?.total ?? 0,
        'data-status-text': props.status.text,
        'data-status-running': props.status.running,
        'data-status-tone': props.status.tone,
        'data-send-enabled': props.sendEnabled,
        selection: props.selection,
        onPickSelection: props.onPickSelection,
        selectionView: selectionView(props.selection, en),
        cleanDraft: props.cleanDraft,
        cleanWorkspace: props.cleanWorkspace,
      },
      props.rows
        .filter((row: { kind: string }) => row.kind === 'user')
        .map((row: { text: string }, index: number) => React.createElement('user-row', { key: index }, row.text)),
    ),
  };
});

import { MChatScreen } from './MChatScreen';

const SESSION = {
  sessionId: 's1', label: null, running: false, backgroundRunning: false,
  contextUsage: null, contextCompactionSupported: false, backendSessionId: null,
  selection: { backend: 'claude', provider: null, model: 'opus', thinking: 'high', connection: 'subscription' }, numTurns: null, costUsd: null,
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

function mountChat(): ReactTestRenderer {
  let renderer!: ReactTestRenderer;
  act(() => { renderer = create(<LangProvider><MChatScreen /></LangProvider>); });
  return renderer;
}

function view(renderer: ReactTestRenderer) {
  return renderer.root.findByType('m-chat-view' as any);
}

function typeAndSend(renderer: ReactTestRenderer, text: string): void {
  act(() => { view(renderer).props.onComposerChange(text); });
  act(() => { view(renderer).props.onSend(); });
}

function renderedUsers(renderer: ReactTestRenderer): string[] {
  return renderer.root.findAllByType('user-row' as any).map((row) => row.children.join(''));
}

let mounted: ReactTestRenderer | null = null;

beforeEach(() => {
  harness.projectId = 'atlas';
  harness.routeParam = 's1';
  harness.agents = ALL_AGENTS;
  harness.sessions = [SESSION];
  harness.transcripts = { s1: emptyTranscript('s1') };
  harness.sendMutateAsync.mockReset();
  harness.createAndSendMutateAsync.mockReset();
  harness.cancelMutate.mockReset();
  harness.setSelectionMutate.mockReset();
  harness.setAgentMutate.mockReset();
  harness.compact.mockReset();
  harness.sendPending = false;
  harness.createAndSendPending = false;
  harness.navigate.mockReset();
  harness.setCurrentProject.mockReset();
  harness.invalidateQueries.mockReset();
  harness.liveState = emptyLiveState();
  harness.liveSyncArgs = null;
  harness.attachmentItems = [];
});

afterEach(() => {
  if (mounted) act(() => mounted?.unmount());
  mounted = null;
});

describe('mobile chat metadata target', () => {
  it('passes the current stable ID/title, and none on a draft switch', () => {
    harness.sessions = [{ ...SESSION, label: 'Renamed', starred: true }];
    mounted = mountChat();
    expect(view(mounted).props.metadataSession).toEqual({ sessionId: 's1', title: 'Renamed', starred: true, running: false });
    harness.routeParam = 'new';
    act(() => mounted!.update(<LangProvider><MChatScreen /></LangProvider>));
    expect(view(mounted).props.metadataSession).toBeNull();
  });
  it('does not offer metadata actions for an unresolved route', () => {
    harness.sessions = [];
    mounted = mountChat();
    expect(view(mounted).props.metadataSession).toBeNull();
  });
});

describe('mobile chat project pinning', () => {
  it('pins the current project to the open session', () => {
    harness.sessions = [{ ...SESSION, projectId: 'orbit' }];

    mounted = mountChat();

    expect(harness.setCurrentProject).toHaveBeenCalledWith('orbit');
  });

  it('leaves the project alone for a new-session draft', () => {
    harness.routeParam = 'new';
    harness.sessions = [{ ...SESSION, projectId: 'orbit' }];

    mounted = mountChat();

    expect(harness.setCurrentProject).not.toHaveBeenCalled();
  });
});

describe('mobile chat run status priority', () => {
  it('uses the live backgroundRunning fact for the running status', () => {
    harness.sessions = [{
      ...SESSION,
      running: true,
      backgroundRunning: true,
      numTurns: 2,
    }];
    harness.liveState = {
      ...emptyLiveState(), running: true, backgroundRunning: true, liveTurns: 2,
    };

    mounted = mountChat();

    expect(view(mounted).props['data-status-running']).toBe(true);
  });

  it('keeps a pending interaction ahead of background status', () => {
    harness.sessions = [{
      ...SESSION,
      running: true,
      backgroundRunning: true,
      numTurns: 1,
    }];
    harness.liveState = {
      ...emptyLiveState(), running: true, backgroundRunning: true, liveTurns: 1,
    };
    harness.transcripts.s1 = {
      sessionId: 's1',
      pendingUserMessages: [],
      turns: [{
        turnIndex: 0,
        messages: [{
          type: 'interaction', text: 'Plan', toolName: null, toolInput: null,
          ts: '2026-08-27T00:00:00.000Z', elapsedMs: null, subtype: 'plan-pending',
          interaction: {
            id: 'plan-1', kind: 'plan-approval', status: 'pending',
            payload: { planContent: '# Plan', planFilePath: null },
          },
        }],
      }],
    };

    mounted = mountChat();

    expect(view(mounted).props['data-status-tone']).toBe('waiting');
    expect(view(mounted).props['data-status-running']).toBe(false);
  });
});

describe('mobile Todo state', () => {
  it('hydrates live sync from the selected session and forwards the resolved snapshot', () => {
    const todos = {
      items: [{ content: 'Inspect state', activeForm: 'Inspecting state', status: 'in_progress' }],
      total: 1,
      completed: 0,
      activeLabel: 'Inspecting state',
      updatedAt: 1,
    };
    harness.sessions = [{ ...SESSION, todos }];
    harness.liveState = { ...emptyLiveState(), todos };

    mounted = mountChat();

    expect(harness.liveSyncArgs?.[3].todos).toBe(todos);
    expect(view(mounted).props['data-todo-count']).toBe(1);
  });
});

describe('mobile attachment send gate', () => {
  it('blocks text while a done attachment is mixed with an error', () => {
    harness.attachmentItems = [
      { id: 'done', status: 'done', progress: 100, meta: { name: 'ok', path: 'ok', size: 1, mimeType: 'text/plain', type: 'file' } },
      { id: 'error', status: 'error', progress: 0, file: new File(['x'], 'bad') },
    ];
    mounted = mountChat();
    act(() => { view(mounted!).props.onComposerChange('send me'); });

    expect(view(mounted).props['data-send-enabled']).toBe(false);
  });
});

describe('mobile UI slash shortcuts', () => {
  it.each(['/unknown hello', '/tmp/file', '/mod', '/model', '/model missing', '/cancel'])('explains blocked input %s without sending or clearing it', (text) => {
    mounted = mountChat();
    typeAndSend(mounted, text);
    expect(view(mounted).props['data-system-lines']).toMatch(/not sent|未发送/i);
    expect(view(mounted).props['data-composer-value']).toBe(text);
    expect(harness.sendMutateAsync).not.toHaveBeenCalled();
    expect(harness.createAndSendMutateAsync).not.toHaveBeenCalled();
  });

  it('opens a new-session draft without sending command text', () => {
    mounted = mountChat();
    typeAndSend(mounted, '/new');
    expect(harness.navigate).toHaveBeenCalledWith('/m/session/new');
    expect(harness.sendMutateAsync).not.toHaveBeenCalled();
  });

  it('cancels and compacts through the existing session actions', () => {
    harness.liveState = { ...emptyLiveState(), running: true };
    harness.sessions = [{ ...SESSION, contextCompactionSupported: true, backendSessionId: 'backend-1' }];
    mounted = mountChat();

    typeAndSend(mounted, '/cancel');
    expect(harness.cancelMutate).toHaveBeenCalledWith({ sessionId: 's1' });
    typeAndSend(mounted, '/compact');
    expect(harness.compact).toHaveBeenCalledOnce();
    expect(harness.sendMutateAsync).not.toHaveBeenCalled();
  });

  it('switches a live model and opens mobile settings locally', () => {
    mounted = mountChat();

    typeAndSend(mounted, '/model sonnet');
    expect(harness.setSelectionMutate.mock.calls[0][0]).toEqual({
      sessionId: 's1', selection: { ...SESSION.selection, model: 'sonnet', thinking: null },
    });
    typeAndSend(mounted, '/settings');
    expect(harness.navigate).toHaveBeenCalledWith('/m/settings');
    typeAndSend(mounted, '/usage');
    expect(harness.navigate).toHaveBeenCalledWith('/m/settings/usage', { state: { from: 'chat' } });
    expect(harness.sendMutateAsync).not.toHaveBeenCalled();
  });

  it('disables cross-backend slash model choices in an existing conversation', () => {
    harness.transcripts.s1 = {
      sessionId: 's1',
      turns: [{ messages: [{ type: 'user', text: 'earlier', createdAt: '2026-05-01T00:00:00Z' }] }],
      pendingUserMessages: [],
    };
    mounted = mountChat();
    act(() => { view(mounted!).props.onComposerChange('/model '); });
    const offered = view(mounted).props.slashSuggestions;
    expect(offered.some((s: { command: string; disabled: boolean }) => s.command === '/model sonnet' && !s.disabled)).toBe(true);
    expect(offered.some((s: { command: string; disabled: boolean }) => s.command.includes('glm-5') && !s.disabled)).toBe(false);
  });

  it('uses a slash-selected model when the draft session is created', () => {
    harness.routeParam = 'new';
    harness.sessions = [];
    harness.createAndSendMutateAsync.mockReturnValue(new Promise(() => {}));
    mounted = mountChat();

    typeAndSend(mounted, '/model sonnet');
    expect(harness.setSelectionMutate).not.toHaveBeenCalled();
    typeAndSend(mounted, 'first turn');

    expect(harness.createAndSendMutateAsync.mock.calls[0][0].selection).toEqual({
      ...SESSION.selection, model: 'sonnet', thinking: null,
    });
  });
});

describe('mobile optimistic sender wiring', () => {
  it('shows an existing-session send before the server settles it', () => {
    const gate = deferred<{ accepted: boolean }>();
    harness.sendMutateAsync.mockReturnValue(gate.promise);
    mounted = mountChat();

    typeAndSend(mounted, 'shown before settlement');

    expect(harness.sendMutateAsync).toHaveBeenCalledOnce();
    expect(renderedUsers(mounted)).toEqual(['shown before settlement']);
    expect(view(mounted).props['data-composer-value']).toBe('');
  });

  it('hands the row over to the transcript without doubling it', async () => {
    const acceptedAt = '2026-08-01T01:00:00.000Z';
    const gate = deferred<{ accepted: boolean; acceptedAt: string }>();
    harness.sendMutateAsync.mockReturnValue(gate.promise);
    mounted = mountChat();

    typeAndSend(mounted, 'handed over');
    expect(renderedUsers(mounted)).toEqual(['handed over']);

    await act(async () => {
      gate.resolve({ accepted: true, acceptedAt });
      await gate.promise;
    });

    const committedTs = '2026-08-01T01:00:01.000Z';
    harness.transcripts.s1 = {
      sessionId: 's1', pendingUserMessages: [],
      turns: [{
        turnIndex: 0,
        messages: [{
          type: 'user', text: 'handed over', toolName: null, toolInput: null,
          ts: committedTs, elapsedMs: null,
        }],
      }],
    };
    act(() => { mounted?.update(<LangProvider><MChatScreen /></LangProvider>); });

    expect(renderedUsers(mounted)).toEqual(['handed over']);
  });

  it('keeps a draft send visible across promotion into the created session', async () => {
    const gate = deferred<{ sessionId: string }>();
    harness.routeParam = 'new';
    harness.sessions = [];
    harness.createAndSendMutateAsync.mockReturnValue(gate.promise);
    mounted = mountChat();

    typeAndSend(mounted, 'new conversation');
    expect(harness.createAndSendMutateAsync).toHaveBeenCalledOnce();
    expect(renderedUsers(mounted)).toEqual(['new conversation']);

    harness.transcripts['s-new'] = emptyTranscript('s-new');
    await act(async () => {
      gate.resolve({ sessionId: 's-new' });
      await gate.promise;
    });
    // The route follows the created session; the row must survive the scope change.
    expect(harness.navigate).toHaveBeenCalledWith('/m/session/s-new', expect.objectContaining({ replace: true }));
    harness.routeParam = 's-new';
    act(() => { mounted?.update(<LangProvider><MChatScreen /></LangProvider>); });

    expect(renderedUsers(mounted)).toEqual(['new conversation']);
  });

  it('restores the composer and reports the failure when a send is rejected', async () => {
    const gate = deferred<{ accepted: boolean }>();
    harness.sendMutateAsync.mockReturnValue(gate.promise);
    mounted = mountChat();

    typeAndSend(mounted, 'restore this send');
    expect(renderedUsers(mounted)).toEqual(['restore this send']);

    await act(async () => {
      gate.reject(new Error('offline'));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(renderedUsers(mounted)).toEqual([]);
    expect(view(mounted).props['data-composer-value']).toBe('restore this send');
    expect(view(mounted).props['data-system-lines']).toContain('offline');
  });

  it('trusts pending authority over a late rejection', async () => {
    const gate = deferred<{ accepted: boolean }>();
    harness.sendMutateAsync.mockReturnValue(gate.promise);
    mounted = mountChat();

    typeAndSend(mounted, 'accepted before HTTP failure');

    await act(async () => {
      harness.liveState = {
        ...emptyLiveState(),
        pendingUser: [{ id: 'pin-1', text: 'accepted before HTTP failure', ts: new Date().toISOString() }],
      };
      gate.reject(new Error('late HTTP failure'));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(renderedUsers(mounted)).toEqual(['accepted before HTTP failure']);
    expect(view(mounted).props['data-composer-value']).toBe('');
    expect(view(mounted).props['data-system-lines']).not.toContain('late HTTP failure');
  });
});

// ── the composer's engine picker (1p sheet) ─────────────────────────────────────────────────────
// The sheet's arithmetic is m-chat-vm's (buildSelectionSheet, itself the desktop menu's); what is
// pinned here is the screen's half: which selection reaches `sessions.setSelection`, and that a
// draft keeps it locally until the session exists.

/** The view opens a sheet through the selection controller, then hands a picked row back. */
function openSelection(renderer: ReactTestRenderer) {
  act(() => { view(renderer).props.selection.setOpen(true); });
  return { ...view(renderer).props.selectionView.sheet, onPick: view(renderer).props.onPickSelection };
}

/** The environment has a capsule and a sheet of its own, beside the engine's. */
function openAgent(renderer: ReactTestRenderer) {
  act(() => { view(renderer).props.selection.setAgentOpen(true); });
  const rows = view(renderer).props.selectionView.agentRows;
  return rows ? { rows, onPick: view(renderer).props.onPickSelection } : null;
}

function tapAgent(renderer: ReactTestRenderer, rowId: string): void {
  const sheet = openAgent(renderer);
  if (!sheet) throw new Error('no agent sheet');
  const row = sheet.rows.find((entry: any) => entry.id === rowId);
  if (!row) throw new Error(`no such agent row: ${rowId}`);
  act(() => { sheet.onPick(row); });
}

/** The sheet's own navigation is MChatSheets' business; from the screen's side a tap is just the row
 *  it hands back, wherever that row was drawn. */
function tap(renderer: ReactTestRenderer, rowId: string): void {
  const sheet = openSelection(renderer);
  const row = sheet.vm.sections.flatMap((section: any) => section.rows).find((r: any) => r.id === rowId);
  if (!row) throw new Error(`no such row: ${rowId} in ${JSON.stringify(sheet.vm.sections.flatMap((s: any) => s.rows.map((r: any) => r.id)))}`);
  act(() => { sheet.onPick(row); });
}

describe('mobile engine picker', () => {
  it.each(['s1', 'new'])('switches engines without a system notice on %s', (route) => {
    harness.routeParam = route;
    harness.setSelectionMutate.mockImplementation((_input, options) => options?.onSuccess?.());
    mounted = mountChat();

    tap(mounted, 'model:claude::sonnet');
    expect(JSON.parse(view(mounted).props['data-system-lines'])).toEqual([]);
    typeAndSend(mounted, '/model sonnet');
    expect(JSON.parse(view(mounted).props['data-system-lines'])).toEqual([]);
  });

  it('sends complete model and thinking selections', () => {
    mounted = mountChat();
    tap(mounted, 'model:claude::sonnet');
    expect(harness.setSelectionMutate.mock.calls[0][0]).toEqual({
      sessionId: 's1', selection: { ...SESSION.selection, model: 'sonnet', thinking: null },
    });

    // The selection reaches the screen through sessions.list; the second pick uses that same base.
    tap(mounted, 'thinking:low');
    expect(harness.setSelectionMutate.mock.calls[1][0]).toEqual({
      sessionId: 's1', selection: { ...SESSION.selection, thinking: 'low' },
    });
  });

  it('a live conversation sees the other backend but cannot select it', () => {
    harness.transcripts.s1 = {
      sessionId: 's1',
      turns: [{ messages: [{ type: 'user', text: 'earlier', createdAt: '2026-05-01T00:00:00Z' }] }],
      pendingUserMessages: [],
    };
    mounted = mountChat();
    const sheet = openSelection(mounted);
    const rows = sheet.vm.sections.flatMap((section: any) => section.rows);
    expect(rows.find((row: any) => row.id === 'model:pi:zai:glm-5')).toMatchObject({ disabled: true, change: null });
    tap(mounted, 'model:pi:zai:glm-5');
    expect(harness.setSelectionMutate).not.toHaveBeenCalled();
  });

  it('a draft keeps its choice locally and carries it into the created session', () => {
    harness.routeParam = 'new';
    harness.sessions = [];
    harness.createAndSendMutateAsync.mockReturnValue(new Promise(() => {}));
    mounted = mountChat();

    tap(mounted, 'model:pi:zai:glm-5');
    expect(harness.setSelectionMutate).not.toHaveBeenCalled();

    typeAndSend(mounted, 'first turn');
    expect(harness.createAndSendMutateAsync.mock.calls[0][0]).toMatchObject({
      selection: { backend: 'pi', model: 'glm-5', provider: 'zai', thinking: null, connection: null },
    });
  });
  it('carries no environment — the agent left the engine sheet for one of its own', () => {
    mounted = mountChat();
    const sheet = openSelection(mounted);
    expect(sheet.vm.sections.map((section: any) => section.key)).not.toContain('agent');
    expect(sheet.vm.sections.flatMap((section: any) => section.rows).map((row: any) => row.id))
      .not.toContain('agent:default');
  });
});

describe('mobile environment picker', () => {
  it('an agent pick goes to sessions.setAgent, and a draft keeps it for its creation', () => {
    mounted = mountChat();
    tapAgent(mounted, 'agent:nimbus');
    expect(harness.setAgentMutate.mock.calls[0][0]).toEqual({ sessionId: 's1', agentName: 'nimbus' });
    expect(harness.setSelectionMutate).not.toHaveBeenCalled();

    harness.routeParam = 'new';
    harness.sessions = [];
    harness.createAndSendMutateAsync.mockReturnValue(new Promise(() => {}));
    mounted = mountChat();
    tapAgent(mounted, 'agent:nimbus');
    expect(harness.setAgentMutate).toHaveBeenCalledOnce();

    typeAndSend(mounted, 'first turn');
    expect(harness.createAndSendMutateAsync.mock.calls[0][0]).toMatchObject({ agentName: 'nimbus' });
  });

  it('the capsule names the fallback a session following the host default will run', () => {
    mounted = mountChat();
    expect(view(mounted).props.selectionView.agentChip).toEqual({ label: 'main', followingDefault: true });
  });

  it('no capsule, and no sheet to open, where there is nothing to choose', () => {
    harness.agents = [{ name: 'main', description: 'the default environment' }];
    mounted = mountChat();
    expect(view(mounted).props.selectionView.agentChip).toBeNull();
    expect(openAgent(mounted)).toBeNull();
  });
});

describe('mobile clean mode', () => {
  it('a draft switches clean on and creates its session clean; off sends no flag', () => {
    harness.routeParam = 'new';
    harness.sessions = [];
    harness.createAndSendMutateAsync.mockReturnValue(new Promise(() => {}));
    mounted = mountChat();
    expect(view(mounted).props.cleanDraft).toMatchObject({ on: false, disabled: false });
    expect(view(mounted).props.cleanWorkspace).toBeNull();
    typeAndSend(mounted, 'plain');
    expect(harness.createAndSendMutateAsync.mock.calls[0][0]).not.toHaveProperty('clean');
    act(() => mounted!.unmount());

    harness.createAndSendMutateAsync.mockReset().mockReturnValue(new Promise(() => {}));
    mounted = mountChat();
    act(() => view(mounted!).props.cleanDraft.onToggle());
    expect(view(mounted).props.cleanDraft.on).toBe(true);
    typeAndSend(mounted, 'clean');
    expect(harness.createAndSendMutateAsync.mock.calls[0][0]).toMatchObject({ clean: true, text: 'clean' });
  });

  it('a clean session has no switch but shows its workspace; other sessions show neither', () => {
    harness.sessions = [{ ...SESSION, clean: true, workspaceDir: '/srv/cortex/workspaces/s1' }];
    mounted = mountChat();
    expect(view(mounted).props.cleanDraft).toBeNull();
    expect(view(mounted).props.cleanWorkspace).toEqual({ dir: '/srv/cortex/workspaces/s1' });
    act(() => mounted!.unmount());

    harness.sessions = [{ ...SESSION, clean: false, workspaceDir: null }];
    mounted = mountChat();
    expect(view(mounted).props.cleanWorkspace).toBeNull();
  });
});

describe('mobile server paths', () => {
  const SRV = { path: '/srv', parent: '/', truncated: false, entries: [{ name: 'atlas', kind: 'dir' }, { name: 'notes.md', kind: 'file' }] };
  afterEach(() => {
    harness.fsListings = {};
    harness.touchRecent.mockReset();
    harness.setAllowedPathsMutate.mockReset();
  });
  const typeAt = (renderer: ReactTestRenderer, text: string): void => {
    act(() => { view(renderer).props.onComposerChange(text); view(renderer).props.paths.completion.track(text, text.length); });
  };

  it('completes @ in the composer and a clean draft sends the pick as an allowed folder', () => {
    harness.routeParam = 'new';
    harness.sessions = [];
    harness.fsListings['/srv/'] = SRV;
    harness.createAndSendMutateAsync.mockReset().mockReturnValue(new Promise(() => {}));
    mounted = mountChat();
    expect(view(mounted).props.paths.allowed).toBeNull();
    act(() => view(mounted!).props.cleanDraft.onToggle());
    typeAt(mounted, 'read @/srv/a');
    const completion = view(mounted).props.paths.completion;
    expect(completion.open).toBe(true);
    expect(completion.suggestions.map((row: { label: string }) => row.label)).toEqual(['atlas']);
    act(() => completion.pick(completion.suggestions[0]));
    expect(view(mounted).props.composerValue).toBe('read /srv/atlas ');
    expect(harness.touchRecent).toHaveBeenCalledWith({ path: '/srv/atlas', kind: 'dir' });
    expect(view(mounted).props.paths.allowed.paths).toEqual([{ path: '/srv/atlas', write: true }]);
    act(() => { view(mounted!).props.onSend(); });
    expect(harness.createAndSendMutateAsync.mock.calls[0][0]).toMatchObject({
      clean: true, allowedPaths: [{ path: '/srv/atlas', write: true }], text: 'read /srv/atlas',
    });
  });

  it('saves a running clean session\'s list right away and leaves a plain session\'s alone', () => {
    harness.routeParam = 's1';
    harness.sessions = [{ ...SESSION, clean: true, workspaceDir: '/w', allowedPaths: [{ path: '/srv/notes.md', write: false }] }];
    mounted = mountChat();
    act(() => view(mounted!).props.paths.insert({ path: '/srv/atlas', kind: 'dir' }));
    expect(view(mounted).props.composerValue).toBe('/srv/atlas ');
    expect(harness.setAllowedPathsMutate.mock.calls[0][0]).toEqual({
      sessionId: 's1', allowedPaths: [{ path: '/srv/notes.md', write: false }, { path: '/srv/atlas', write: true }],
    });
    act(() => mounted!.unmount());

    harness.sessions = [{ ...SESSION, clean: false }];
    mounted = mountChat();
    expect(view(mounted).props.paths.allowed).toBeNull();
    act(() => view(mounted!).props.paths.insert({ path: '/srv/atlas', kind: 'dir' }));
    expect(harness.setAllowedPathsMutate).toHaveBeenCalledTimes(1);
  });
});
