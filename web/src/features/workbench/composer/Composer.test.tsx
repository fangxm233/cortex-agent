import type { ComponentProps } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LangProvider } from '@/i18n';
import type { ModelOption } from '@/features/session/list/selection-menu';

const MODEL_OPTION: ModelOption = {
  id: 'claude-sonnet', backend: 'claude', provider: null, group: 'claude',
  active: false, disabled: false, disabledReason: null, favorite: true,
  selection: { backend: 'claude', provider: null, model: 'claude-sonnet', thinking: null, connection: 'subscription' },
};

const harness = vi.hoisted(() => ({
  send: vi.fn(),
  cancel: vi.fn(),
  setSelectedSession: vi.fn(),
  pickModel: vi.fn(),
  openSettings: vi.fn(),
  openUsage: vi.fn(),
  attachmentItems: [] as any[],
  attachmentRetry: vi.fn(),
  createPending: false,
  draftSelection: { selection: null, agentName: null } as {
    selection: null; agentName: null; clean?: boolean; allowedPaths?: { device?: string; path: string; write: boolean }[];
  },
  setDraftSelection: vi.fn(),
  // Query data by key root; every query stays empty unless a test stocks it.
  queries: {} as Record<string, unknown>,
  touchRecent: vi.fn(),
  setAllowedPaths: vi.fn(),
}));

vi.mock('@tanstack/react-query', () => ({
  useMutation: (options: { __kind?: string }) => ({
    cancel: { mutate: harness.cancel, isPending: false },
    create: { mutateAsync: harness.send, isPending: harness.createPending },
    touch: { mutate: harness.touchRecent, isPending: false },
    setAllowed: { mutate: harness.setAllowedPaths, isPending: false, error: null },
  } as Record<string, unknown>)[options.__kind ?? ''] ?? { mutateAsync: harness.send, isPending: false },
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
  keepPreviousData: (previous: unknown) => previous,
  useQuery: (options: { queryKey?: unknown[] }) => ({
    data: harness.queries[String(options?.queryKey?.[0] ?? '')],
    isPending: false,
  }),
}));

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    sessions: {
      send: { mutationOptions: () => ({ __kind: 'send' }) },
      cancel: { mutationOptions: () => ({ __kind: 'cancel' }) },
      createAndSend: { mutationOptions: () => ({ __kind: 'create' }) },
      setAllowedPaths: { mutationOptions: () => ({ __kind: 'setAllowed' }) },
      window: { queryFilter: () => ({}) },
      list: { queryFilter: () => ({}) },
      get: { queryFilter: () => ({}) },
      cacheHeat: { queryFilter: () => ({}) },
      search: { queryOptions: () => ({ queryKey: ['sessions.search'] }) },
    },
    // A folder listing is stocked per path: `fs.list:<path>`.
    fs: {
      list: { queryOptions: (input: { path: string }) => ({ queryKey: [`fs.list:${input.path}`] }) },
      recent: { queryOptions: () => ({ queryKey: ['fs.recent'] }), queryKey: () => ['fs.recent'] },
      touchRecent: { mutationOptions: () => ({ __kind: 'touch' }) },
    },
    machines: { list: { queryOptions: () => ({ queryKey: ['machines.list'] }) } },
    config: { get: { queryOptions: () => ({ queryKey: ['config.get'] }) } },
    skills: { session: { queryOptions: () => ({ queryKey: ['skills.session'] }) } },
  }),
}));

vi.mock('@/features/projects/useProjectSessions', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/features/projects/useProjectSessions')>(),
  useProjectSessions: () => ({ data: harness.queries['projectSessions'] }),
}));

vi.mock('@/features/session/state/SelectedSessionProvider', async () => {
  return {
    useSelectedSession: () => {
      return {
        selectCreatedSession: vi.fn(),
        setSelectedSession: harness.setSelectedSession,
        draftSelection: harness.draftSelection,
        setDraftSelection: harness.setDraftSelection,
        pendingCreatedSession: null,
        draftReloadToken: 0,
      };
    },
  };
});

vi.mock('./SessionSelector', async () => {
  const React = await import('react');
  return {
    SessionSelectorView: () => React.createElement('selection-chip'),
    AgentSelectorView: () => React.createElement('agent-chip'),
    CleanToggleView: (props: object) => React.createElement('clean-toggle', props),
    CleanWorkspaceChip: (props: object) => React.createElement('clean-workspace-chip', props),
  };
});

vi.mock('./AllowedPaths', async () => {
  const React = await import('react');
  return { AllowedPathsChip: (props: object) => React.createElement('allowed-paths-chip', props) };
});

vi.mock('@/features/session/composer/useSessionSelection', () => {
  return {
    useSessionSelection: () => ({
      open: false, setOpen: vi.fn(),
      effective: {
        backend: 'claude', model: 'claude-opus-5', provider: null,
        thinking: 'high', connection: 'subscription',
      },
      agentName: null,
      favoriteOptions: [MODEL_OPTION],
      modelGroups: [], thinkingOptions: [], modeOptions: [],
      modelsReady: true,
      pickModel: harness.pickModel, pickThinking: vi.fn(),
    }),
  };
});

vi.mock('./DraftProjectSelector', async () => {
  const React = await import('react');
  return {
    DraftProjectSelector: ({ disabled }: { disabled?: boolean }) =>
      React.createElement('draft-project-selector', { disabled }),
  };
});

vi.mock('@/features/media/MediaViewer', () => ({ useMediaViewer: () => ({ openMedia: vi.fn() }) }));
vi.mock('@/features/media/DocViewer', () => ({ useDocViewer: () => ({ openDoc: vi.fn() }) }));
vi.mock('@/features/attachments/useAttachmentUploads', () => ({
  useAttachmentUploads: () => ({
    items: harness.attachmentItems,
    completed: harness.attachmentItems.filter((item: any) => item.status === 'done' && item.meta).map((item: any) => item.meta),
    hasNonDone: harness.attachmentItems.some((item: any) => item.status !== 'done'),
    addFiles: vi.fn(), remove: vi.fn(), retry: harness.attachmentRetry, replaceRestored: vi.fn(), mergeRestored: vi.fn(), reset: vi.fn(),
  }),
}));

import { Composer } from './Composer';
import { ComposerActionRow } from './ComposerActionRow';

function mountComposer(
  compact: () => void,
  overrides: Partial<ComponentProps<typeof Composer>> = {},
): ReactTestRenderer {
  let renderer!: ReactTestRenderer;
  act(() => { renderer = create(
    <LangProvider>
      <Composer
        sessionId="s1"
        running
        turns={1}
        cost={null}
        turnClock={null}
        currentSelection={{ backend: 'claude', provider: null, model: 'claude-opus-5', thinking: 'high', connection: 'subscription' }}
        hasHistory
        optimistic={{
          pendingUser: [],
          prepare: () => ({ clientId: 'c1', text: '', attachments: [], createdAt: 0 }) as never,
          enqueue: () => {},
          accept: () => true,
          reject: () => true,
        }}
        compactAction={{ onCompact: compact, pending: false, disabled: false, status: null, error: null, disabledReason: null }}
        onOpenSettings={harness.openSettings}
        onOpenUsage={harness.openUsage}
        dropTargetRef={{ current: null }}
        {...overrides}
      />
    </LangProvider>,
  ); });
  return renderer;
}

function enterCommand(renderer: ReactTestRenderer, command: string): void {
  act(() => renderer.root.findByProps({ 'data-composer-input': true }).props.onChange({ target: { value: command } }));
  act(() => renderer.root.findByProps({ 'data-composer-input': true }).props.onKeyDown({ key: 'Enter', shiftKey: false, preventDefault: vi.fn() }));
}

describe('Composer material', () => {
  it('shares the filter-free card material through a transparent input', () => {
    const tree = mountComposer(vi.fn());
    const input = tree.root.findByProps({ 'data-composer-input': true });
    expect(input.props.style.background).toBe('transparent');
    expect(input.props.style.color).toBe('var(--proto-ink)');
    const card = tree.root.find((node) => node.props.style?.background === 'var(--material-card-bg)');
    expect(card.props.style.backdropFilter).toBeUndefined();
    expect(card.props.style.boxShadow).toContain('var(--material-card-shadow)');
    act(() => tree.unmount());
  });
});

describe('Composer send cluster', () => {
  const card = (tree: ReactTestRenderer) => tree.root.find((node) => node.props.style?.background === 'var(--material-card-bg)');
  const send = (tree: ReactTestRenderer) => tree.root.findByProps({ 'data-action': 'send' });

  it('sends with an ink circle and never rings the card in the accent', () => {
    const tree = mountComposer(vi.fn(), { running: false });
    expect(send(tree).props.disabled).toBe(true);
    expect(send(tree).props.style.background).toBe('var(--proto-line)');
    expect(card(tree).props.style.boxShadow).toContain('var(--proto-line)');
    act(() => tree.root.findByProps({ 'data-composer-input': true }).props.onChange({ target: { value: 'hello' } }));
    expect(send(tree).props.disabled).toBe(false);
    expect(send(tree).props.style.background).toBe('var(--ink-solid-bg)');
    expect(send(tree).props.style.boxShadow).toBeUndefined();
    expect(card(tree).props.style.boxShadow).toContain('var(--proto-line-3)');
    expect(card(tree).props.style.boxShadow).not.toContain('accent');
    act(() => tree.unmount());
  });

  it('firms the card\'s hairline while focus is inside it, without an accent outline', () => {
    const tree = mountComposer(vi.fn(), { running: false });
    expect(card(tree).props.className).toBeUndefined();
    act(() => card(tree).props.onFocus());
    expect(card(tree).props.style.boxShadow).toContain('var(--proto-line-3)');
    act(() => card(tree).props.onBlur({ currentTarget: { contains: () => false }, relatedTarget: null }));
    expect(card(tree).props.style.boxShadow).not.toContain('var(--proto-line-3)');
    act(() => tree.unmount());
  });

  it('shows only Stop mid-turn while the input is empty and only Send once there is a draft', () => {
    const tree = mountComposer(vi.fn(), { running: true });
    const input = () => tree.root.findByProps({ 'data-composer-input': true });
    expect(tree.root.findAllByProps({ 'data-action': 'send' })).toHaveLength(0);
    const stop = tree.root.findByProps({ 'data-action': 'stop' });
    expect(stop.props.style.background).toBe('var(--ink-solid-bg)');
    expect(stop.findByType('span').props.style.borderRadius).toBe(2);
    act(() => input().props.onChange({ target: { value: 'steer' } }));
    expect(tree.root.findAllByProps({ 'data-action': 'stop' })).toHaveLength(0);
    expect(send(tree).props.disabled).toBe(false);
    expect(send(tree).props.style.background).toBe('var(--ink-solid-bg)');
    act(() => input().props.onChange({ target: { value: '  ' } }));
    expect(tree.root.findAllByProps({ 'data-action': 'send' })).toHaveLength(0);
    expect(tree.root.findAllByProps({ 'data-action': 'stop' })).toHaveLength(1);
    act(() => tree.unmount());
  });
});

describe('Composer draft project selector', () => {
  it('renders only for drafts and locks while create-and-send is pending', () => {
    const live = mountComposer(() => {});
    expect(live.root.findAllByType('draft-project-selector' as any)).toHaveLength(0);
    act(() => live.unmount());

    harness.createPending = true;
    const draft = mountComposer(() => {}, { isDraft: true });
    expect(draft.root.findByType('draft-project-selector' as any).props.disabled).toBe(true);
    harness.createPending = false;
    act(() => draft.unmount());
  });
});

describe('Composer clean mode', () => {
  afterEach(() => {
    harness.draftSelection = { selection: null, agentName: null };
    harness.setDraftSelection.mockReset();
    harness.send.mockReset();
    harness.createPending = false;
  });
  const sendDraft = (renderer: ReactTestRenderer) => {
    act(() => renderer.root.findByProps({ 'data-composer-input': true }).props.onChange({ target: { value: 'hello' } }));
    act(() => renderer.root.findByProps({ 'data-composer-input': true }).props.onKeyDown({ key: 'Enter', shiftKey: false, preventDefault: vi.fn() }));
  };

  it('offers the toggle on every draft and locks it while the session is created', () => {
    const draft = mountComposer(() => {}, { isDraft: true, running: false });
    const toggle = draft.root.findByType('clean-toggle' as any);
    expect(toggle.props).toMatchObject({ on: false, disabled: false });
    act(() => toggle.props.onToggle());
    expect(harness.setDraftSelection).toHaveBeenCalledWith({ clean: true });
    act(() => draft.unmount());

    harness.createPending = true;
    harness.draftSelection = { selection: null, agentName: null, clean: true };
    const creating = mountComposer(() => {}, { isDraft: true, running: false });
    expect(creating.root.findByType('clean-toggle' as any).props).toMatchObject({ on: true, disabled: true });
    act(() => creating.unmount());
  });

  it('creates the session clean only when the toggle is on', () => {
    harness.send.mockResolvedValue({ sessionId: 'new', acceptedAt: 'now' });
    const plain = mountComposer(() => {}, { isDraft: true, sessionId: '', running: false });
    sendDraft(plain);
    expect(harness.send.mock.calls[0][0]).not.toHaveProperty('clean');
    act(() => plain.unmount());

    harness.draftSelection = { selection: null, agentName: null, clean: true };
    const clean = mountComposer(() => {}, { isDraft: true, sessionId: '', running: false });
    sendDraft(clean);
    expect(harness.send.mock.calls[1][0]).toMatchObject({ clean: true, text: 'hello' });
    act(() => clean.unmount());
  });

  it('consumes the stored clean choice only when its session is created', async () => {
    const cleanKey = 'cortex.composerDraftClean.new.local.general';
    const store = new Map([[cleanKey, '1']]);
    vi.stubGlobal('window', { localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    } });
    harness.draftSelection = { selection: null, agentName: null, clean: true };
    harness.send.mockRejectedValueOnce(new Error('offline'));
    const failed = mountComposer(() => {}, { isDraft: true, sessionId: '', running: false });
    sendDraft(failed);
    await act(async () => {});
    expect(store.get(cleanKey)).toBe('1');
    act(() => failed.unmount());

    harness.send.mockResolvedValueOnce({ sessionId: 'new', acceptedAt: 'now' });
    const created = mountComposer(() => {}, { isDraft: true, sessionId: '', running: false });
    sendDraft(created);
    await act(async () => {});
    expect(store.has(cleanKey)).toBe(false);
    act(() => created.unmount());
    vi.unstubAllGlobals();
  });

  it('shows a running clean session its workspace and nothing on other sessions', () => {
    const plain = mountComposer(() => {}, { currentClean: false });
    expect(plain.root.findAllByType('clean-toggle' as any)).toHaveLength(0);
    expect(plain.root.findAllByType('clean-workspace-chip' as any)).toHaveLength(0);
    act(() => plain.unmount());

    const clean = mountComposer(() => {}, { currentClean: true, workspaceDir: '/srv/cortex/workspaces/ab12' });
    expect(clean.root.findAllByType('clean-toggle' as any)).toHaveLength(0);
    expect(clean.root.findByType('clean-workspace-chip' as any).props.workspaceDir).toBe('/srv/cortex/workspaces/ab12');
    act(() => clean.unmount());
  });
});

describe('Composer UI slash shortcuts', () => {
  it.each(['/unknown hello', '/model missing', '/new extra'])('explains blocked input %s and keeps the draft', (text) => {
    const renderer = mountComposer(() => {});
    enterCommand(renderer, text);
    expect(renderer.root.findByProps({ 'data-slash-error': true }).props.children).toMatch(/not sent|未发送/i);
    expect(renderer.root.findByProps({ 'data-composer-input': true }).props.value).toBe(text);
    expect(harness.send).not.toHaveBeenCalled();
    act(() => renderer.root.findByProps({ 'data-composer-input': true }).props.onChange({ target: { value: 'ordinary message' } }));
    expect(renderer.root.findAllByProps({ 'data-slash-error': true })).toHaveLength(0);
    act(() => renderer.unmount());
  });

  it('shows feedback when Send is clicked for an unavailable command', () => {
    const renderer = mountComposer(() => {}, { running: false });
    act(() => renderer.root.findByProps({ 'data-composer-input': true }).props.onChange({ target: { value: '/cancel' } }));
    act(() => renderer.root.findByProps({ 'data-action': 'send' }).props.onClick());
    expect(renderer.root.findByProps({ 'data-slash-error': true }).props.children).toMatch(/unavailable|不可用/i);
    expect(renderer.root.findByProps({ 'data-composer-input': true }).props.value).toBe('/cancel');
    act(() => renderer.unmount());
  });

  it('routes every local command locally instead of sending them', () => {
    const compact = vi.fn();
    const renderer = mountComposer(compact);

    enterCommand(renderer, '/new');
    enterCommand(renderer, '/cancel');
    enterCommand(renderer, '/compact');
    enterCommand(renderer, '/model claude-sonnet');
    enterCommand(renderer, '/settings');
    enterCommand(renderer, '/usage');

    expect(harness.setSelectedSession).toHaveBeenCalledWith('__draft__');
    expect(harness.cancel).toHaveBeenCalledWith({ sessionId: 's1' });
    expect(compact).toHaveBeenCalledOnce();
    expect(harness.pickModel).toHaveBeenCalledWith(MODEL_OPTION);
    expect(harness.openSettings).toHaveBeenCalledOnce();
    expect(harness.openUsage).toHaveBeenCalledOnce();
    expect(harness.send).not.toHaveBeenCalled();
    act(() => renderer.unmount());
  });
});

describe('Composer slash palette keyboard', () => {
  afterEach(() => { harness.queries = {}; harness.send.mockReset(); });

  const key = (renderer: ReactTestRenderer, name: string): void => {
    act(() => renderer.root.findByProps({ 'data-composer-input': true }).props.onKeyDown({ key: name, shiftKey: false, preventDefault: vi.fn() }));
  };
  const type = (renderer: ReactTestRenderer, value: string): void => {
    act(() => renderer.root.findByProps({ 'data-composer-input': true }).props.onChange({ target: { value } }));
  };
  const active = (renderer: ReactTestRenderer): string =>
    renderer.root.findByProps({ 'data-slash-active': true }).props['data-slash-command'];

  it('moves the highlight with the arrow keys and runs the highlighted command on Enter', () => {
    const renderer = mountComposer(() => {});
    type(renderer, '/');
    expect(active(renderer)).toBe('/new');
    key(renderer, 'ArrowDown');
    key(renderer, 'ArrowDown');
    key(renderer, 'ArrowDown');
    key(renderer, 'ArrowDown');
    expect(active(renderer)).toBe('/settings');
    key(renderer, 'ArrowDown');
    key(renderer, 'ArrowDown');
    expect(active(renderer)).toBe('/new');
    key(renderer, 'ArrowUp');
    expect(active(renderer)).toBe('/usage');
    key(renderer, 'Enter');
    expect(harness.openUsage).toHaveBeenCalled();
    expect(harness.send).not.toHaveBeenCalled();
    act(() => renderer.unmount());
  });

  it('lists the session skills, puts a picked one in, and sends it on the next Enter', () => {
    harness.queries['skills.session'] = [
      { plugin: 'cortex-coder', namespace: 'cortex-coder', name: 'develop', description: 'Implement a change' },
    ];
    harness.send.mockResolvedValue({ accepted: true, acceptedAt: 'now' });
    const renderer = mountComposer(() => {});
    type(renderer, '/dev');
    expect(active(renderer)).toBe('/cortex-coder:develop');
    key(renderer, 'Tab');
    expect(renderer.root.findByProps({ 'data-composer-input': true }).props.value).toBe('/cortex-coder:develop ');
    type(renderer, '/cortex-coder:develop fix the rail');
    key(renderer, 'Enter');
    expect(harness.send).toHaveBeenCalledWith({ sessionId: 's1', text: '/cortex-coder:develop fix the rail' });
    act(() => renderer.unmount());
  });
});

describe('Composer attachment send gate', () => {
  it('blocks text when done metadata is mixed with an upload error', () => {
    harness.attachmentItems = [
      { id: 'done', status: 'done', progress: 100, meta: { name: 'ok', path: 'ok', size: 1, mimeType: 'text/plain', type: 'file' } },
      { id: 'error', status: 'error', progress: 0, file: new File(['x'], 'bad') },
    ];
    // Idle, so the gated send stays on screen as a disabled circle (mid-turn it would be hidden).
    const renderer = mountComposer(() => {}, { running: false });
    act(() => renderer.root.findByProps({ 'data-composer-input': true }).props.onChange({ target: { value: 'send me' } }));

    expect(renderer.root.findByProps({ 'data-action': 'send' }).props.disabled).toBe(true);
    const retry = renderer.root.findAll((node) => node.props.role === 'button' && node.children.join('') === 'Failed')[0];
    act(() => retry.props.onClick({ stopPropagation: vi.fn() }));
    expect(harness.attachmentRetry).toHaveBeenCalledWith('error');
    act(() => renderer.unmount());
    harness.attachmentItems = [];
    harness.attachmentRetry.mockReset();
  });
});


describe('Composer command browsing', () => {
  it.each(['unfinished draft', '   ', ''])('preserves existing text when Commands opens (%j)', (text) => {
    const tree = mountComposer(vi.fn());
    act(() => tree.root.findByProps({ 'data-composer-input': true }).props.onChange({ target: { value: text } }));
    const actions = tree.root.find((node) => typeof node.props.onCommands === 'function');
    act(() => actions.props.onCommands());
    expect(tree.root.findByProps({ 'data-composer-input': true }).props.value).toBe(text || '/');
    expect(tree.root.findAll((node) => Array.isArray(node.props.suggestions) && node.props.suggestions.length > 0).length).toBeGreaterThan(0);
    act(() => tree.unmount());
  });
});

describe('Composer quote', () => {
  it('shows the quoted reply, sends it above the text as a blockquote, then drops it', () => {
    harness.send.mockResolvedValue({ accepted: true, acceptedAt: 'now' });
    harness.send.mockClear();
    const onClearQuote = vi.fn();
    const tree = mountComposer(() => {}, { running: false, quote: 'the plan\nstep two', onClearQuote });
    expect(tree.root.findAllByProps({ 'data-composer-quote': '' })).toHaveLength(1);
    act(() => tree.root.findByProps({ 'data-composer-input': true }).props.onChange({ target: { value: 'why?' } }));
    act(() => tree.root.findByProps({ 'data-composer-input': true }).props.onKeyDown({ key: 'Enter', shiftKey: false, preventDefault: vi.fn() }));
    expect(harness.send.mock.calls[0][0]).toMatchObject({ sessionId: 's1', text: '> the plan\n> step two\n\nwhy?' });
    expect(onClearQuote).toHaveBeenCalledTimes(1);
    act(() => tree.unmount());
  });
});

describe('Composer @ path completion', () => {
  const SRV = {
    path: '/srv', parent: '/', truncated: false,
    entries: [{ name: 'nimbus', kind: 'dir' }, { name: 'notes.md', kind: 'file' }, { name: 'atlas', kind: 'dir' }],
  };
  const NIMBUS = { path: '/srv/nimbus', parent: '/srv', truncated: false, entries: [{ name: 'run log.txt', kind: 'file' }] };
  afterEach(() => {
    harness.queries = {};
    harness.draftSelection = { selection: null, agentName: null };
    harness.setDraftSelection.mockReset();
    harness.touchRecent.mockReset();
    harness.setAllowedPaths.mockReset();
    harness.send.mockReset();
  });
  const input = (renderer: ReactTestRenderer) => renderer.root.findByProps({ 'data-composer-input': true });
  const type = (renderer: ReactTestRenderer, value: string): void => {
    act(() => input(renderer).props.onChange({ target: { value, selectionStart: value.length } }));
  };
  const key = (renderer: ReactTestRenderer, name: string): void => {
    act(() => input(renderer).props.onKeyDown({ key: name, shiftKey: false, preventDefault: vi.fn() }));
  };
  const rows = (renderer: ReactTestRenderer): string[] =>
    renderer.root.findAll((node) => node.type === 'button' && node.props['data-path-row'] !== undefined)
      .map((node) => node.props['data-path-row']);
  const active = (renderer: ReactTestRenderer): string =>
    renderer.root.findByProps({ 'data-path-active': true }).props['data-path-row'];
  const menus = (renderer: ReactTestRenderer) => renderer.root.findAll((node) => node.props['data-menu'] === 'path');

  it('opens on @ with recents, the server home and online devices', () => {
    harness.queries['fs.recent'] = [{ path: '/srv/nimbus', kind: 'dir', usedAt: '2026-01-01T00:00:00Z' }];
    harness.queries['machines.list'] = [{ name: 'gpu-box', online: true }, { name: 'old-box', online: false }];
    const renderer = mountComposer(() => {}, { running: false });
    type(renderer, 'mail a@b');
    expect(menus(renderer)).toHaveLength(0);
    type(renderer, 'see @');
    expect(rows(renderer)).toEqual(['recent:/srv/nimbus', 'device:', 'device:gpu-box']);
    act(() => renderer.unmount());
  });

  it('walks folders with the keys and inserts the pick, recording it as recent', () => {
    harness.queries['fs.list:/srv/'] = SRV;
    harness.queries['fs.list:/srv/nimbus/'] = NIMBUS;
    const renderer = mountComposer(() => {}, { running: false });
    type(renderer, 'read @/srv/n');
    expect(rows(renderer)).toEqual(['entry:nimbus', 'entry:notes.md']);
    key(renderer, 'Tab');
    expect(input(renderer).props.value).toBe('read @/srv/nimbus/');
    expect(rows(renderer)).toEqual(['entry:run log.txt', 'folder']);
    key(renderer, 'ArrowDown');
    expect(active(renderer)).toBe('folder');
    key(renderer, 'ArrowUp');
    key(renderer, 'Enter');
    expect(input(renderer).props.value).toBe('read `/srv/nimbus/run log.txt` ');
    expect(menus(renderer)).toHaveLength(0);
    expect(harness.touchRecent).toHaveBeenCalledWith({ path: '/srv/nimbus/run log.txt', kind: 'file' });
    expect(harness.send).not.toHaveBeenCalled();
    act(() => renderer.unmount());
  });

  it('closes on Escape keeping the text, and Enter then sends', () => {
    harness.queries['fs.list:/srv/'] = SRV;
    harness.send.mockResolvedValue({ accepted: true, acceptedAt: 'now' });
    const renderer = mountComposer(() => {}, { running: false });
    type(renderer, 'see @/srv/zz');
    expect(renderer.root.findByProps({ 'data-path-status': 'empty' })).toBeTruthy();
    key(renderer, 'Escape');
    expect(menus(renderer)).toHaveLength(0);
    expect(input(renderer).props.value).toBe('see @/srv/zz');
    const select = (caret: number) => act(() => input(renderer).props.onSelect({ currentTarget: { value: 'see @/srv/zz', selectionStart: caret } }));
    select(0);
    select(12);
    expect(menus(renderer)).toHaveLength(0);
    key(renderer, 'Enter');
    expect(harness.send).toHaveBeenCalledWith({ sessionId: 's1', text: 'see @/srv/zz' });
    act(() => renderer.unmount());
  });

  it('opens again once the text moves on to a new @', () => {
    const renderer = mountComposer(() => {}, { running: false });
    type(renderer, 'see @/srv/zz');
    key(renderer, 'Escape');
    type(renderer, 'see @/srv/zz and');
    type(renderer, 'see @/srv/zz and @');
    expect(menus(renderer)).toHaveLength(1);
    act(() => renderer.unmount());
  });

  it('shows why a folder cannot be listed in the menu', () => {
    const renderer = mountComposer(() => {}, { running: false });
    type(renderer, '@gpu-box:/data/');
    expect(renderer.root.findByProps({ 'data-path-status': 'loading' })).toBeTruthy();
    act(() => renderer.unmount());
  });

  it('adds a pick to a clean draft\'s allowed folders, with write access', () => {
    harness.queries['fs.list:/srv/'] = SRV;
    harness.draftSelection = { selection: null, agentName: null, clean: true };
    const renderer = mountComposer(() => {}, { isDraft: true, sessionId: '', running: false });
    expect(renderer.root.findByType('allowed-paths-chip' as any).props.control.paths).toEqual([]);
    type(renderer, '@/srv/at');
    key(renderer, 'Enter');
    expect(input(renderer).props.value).toBe('/srv/atlas ');
    expect(harness.setDraftSelection).toHaveBeenCalledWith({ allowedPaths: [{ path: '/srv/atlas', write: true }] });
    act(() => renderer.unmount());
  });

  it('saves a pick into a running clean session\'s list and leaves other sessions alone', () => {
    harness.queries['fs.list:/srv/'] = SRV;
    const clean = mountComposer(() => {}, {
      running: false, currentClean: true, workspaceDir: '/w', allowedPaths: [{ path: '/srv/nimbus', write: false }],
    });
    expect(clean.root.findByType('clean-workspace-chip' as any).props.allowed.paths).toEqual([{ path: '/srv/nimbus', write: false }]);
    type(clean, '@/srv/at');
    key(clean, 'Enter');
    expect(harness.setAllowedPaths).toHaveBeenCalledWith(
      { sessionId: 's1', allowedPaths: [{ path: '/srv/nimbus', write: false }, { path: '/srv/atlas', write: true }] },
      expect.anything(),
    );
    act(() => clean.unmount());

    const plain = mountComposer(() => {}, { running: false });
    type(plain, '@/srv/at');
    key(plain, 'Enter');
    expect(input(plain).props.value).toBe('/srv/atlas ');
    expect(harness.setAllowedPaths).toHaveBeenCalledTimes(1);
    expect(harness.setDraftSelection).not.toHaveBeenCalled();
    act(() => plain.unmount());
  });

  it('sends a clean draft\'s folders with the session it creates', () => {
    harness.send.mockResolvedValue({ sessionId: 'new', acceptedAt: 'now' });
    harness.draftSelection = { selection: null, agentName: null, clean: true, allowedPaths: [{ device: 'gpu-box', path: '/data', write: false }] };
    const renderer = mountComposer(() => {}, { isDraft: true, sessionId: '', running: false });
    type(renderer, 'hello');
    key(renderer, 'Enter');
    expect(harness.send.mock.calls[0][0]).toMatchObject({
      clean: true, allowedPaths: [{ device: 'gpu-box', path: '/data', write: false }], text: 'hello',
    });
    act(() => renderer.unmount());
  });

  it('opens the path browser from the ＋ menu and inserts its pick at the end of the text', () => {
    vi.stubGlobal('window', { addEventListener: vi.fn(), removeEventListener: vi.fn() });
    harness.queries['fs.list:~/'] = SRV;
    const renderer = mountComposer(() => {}, { running: false });
    type(renderer, 'look at');
    act(() => renderer.root.findByType(ComposerActionRow).props.onServerPath());
    expect(renderer.root.findAll((node) => node.props['data-menu'] === 'path-browser')).toHaveLength(1);
    act(() => renderer.root.findByProps({ 'data-browser-take': 'atlas' }).props.onClick());
    expect(input(renderer).props.value).toBe('look at /srv/atlas ');
    expect(renderer.root.findAll((node) => node.props['data-menu'] === 'path-browser')).toHaveLength(0);
    expect(harness.touchRecent).toHaveBeenCalledWith({ path: '/srv/atlas', kind: 'dir' });
    act(() => renderer.unmount());
    vi.unstubAllGlobals();
  });
});

describe('Composer # conversation references', () => {
  const OTHER = 'aaaa1111-0000-4000-8000-000000000001';
  afterEach(() => {
    harness.queries = {};
    harness.send.mockReset();
  });
  const input = (renderer: ReactTestRenderer) => renderer.root.findByProps({ 'data-composer-input': true });
  const type = (renderer: ReactTestRenderer, value: string): void => {
    act(() => input(renderer).props.onChange({ target: { value, selectionStart: value.length } }));
  };
  const key = (renderer: ReactTestRenderer, name: string): void => {
    act(() => input(renderer).props.onKeyDown({ key: name, shiftKey: false, preventDefault: vi.fn() }));
  };
  const rows = (renderer: ReactTestRenderer): string[] =>
    renderer.root.findAll((node) => node.type === 'button' && node.props['data-session-ref-row'] !== undefined)
      .map((node) => node.props['data-session-ref-row']);
  const chips = (renderer: ReactTestRenderer) => renderer.root.findAll((node) => node.props['data-session-ref'] !== undefined);
  const stock = () => {
    harness.queries['projectSessions'] = [
      { sessionId: 's1', projectId: 'general', label: 'This one', lastUsedAt: '2026-05-01T00:00:00Z', createdAt: '' },
      { sessionId: OTHER, projectId: 'general', label: 'Quota gate', lastUsedAt: '2026-04-01T00:00:00Z', createdAt: '' },
    ];
  };

  it('picks a conversation into a chip and sends it as the trailing link block', () => {
    stock();
    harness.send.mockResolvedValue({ accepted: true, acceptedAt: 'now' });
    const renderer = mountComposer(() => {}, { running: false });
    type(renderer, 'compare with #');
    expect(rows(renderer)).toEqual([OTHER]);
    key(renderer, 'Enter');
    expect(input(renderer).props.value).toBe('compare with ');
    expect(chips(renderer)).toHaveLength(1);
    expect(harness.send).not.toHaveBeenCalled();
    key(renderer, 'Enter');
    expect(harness.send).toHaveBeenCalledWith({
      sessionId: 's1', text: `compare with\n\n[Quota gate](cortex://session/${OTHER})`,
    });
    expect(chips(renderer)).toHaveLength(0);
    act(() => renderer.unmount());
  });

  it('sends a message that only references, and a removed chip is not sent', () => {
    stock();
    harness.send.mockResolvedValue({ accepted: true, acceptedAt: 'now' });
    const renderer = mountComposer(() => {}, { running: false });
    const send = () => renderer.root.findByProps({ 'data-action': 'send' });
    type(renderer, '#');
    key(renderer, 'Tab');
    expect(input(renderer).props.value).toBe('');
    expect(send().props.disabled).toBe(false);
    act(() => chips(renderer)[0].findByProps({ 'aria-label': 'Remove referenced conversation' }).props.onClick());
    expect(chips(renderer)).toHaveLength(0);
    expect(send().props.disabled).toBe(true);
    type(renderer, '#');
    key(renderer, 'Enter');
    act(() => send().props.onClick());
    expect(harness.send).toHaveBeenCalledWith({ sessionId: 's1', text: `[Quota gate](cortex://session/${OTHER})` });
    act(() => renderer.unmount());
  });

  it('closes on Escape keeping the text, so Enter then sends it as typed', () => {
    stock();
    harness.send.mockResolvedValue({ accepted: true, acceptedAt: 'now' });
    const renderer = mountComposer(() => {}, { running: false });
    type(renderer, 'issue #');
    expect(renderer.root.findAll((node) => node.props['data-menu'] === 'session-ref')).toHaveLength(1);
    key(renderer, 'Escape');
    expect(renderer.root.findAll((node) => node.props['data-menu'] === 'session-ref')).toHaveLength(0);
    key(renderer, 'Enter');
    expect(harness.send).toHaveBeenCalledWith({ sessionId: 's1', text: 'issue #' });
    act(() => renderer.unmount());
  });
});

describe('Composer input method guard', () => {
  const input = (renderer: ReactTestRenderer) => renderer.root.findByProps({ 'data-composer-input': true });
  const press = (renderer: ReactTestRenderer, event: Record<string, unknown>) => {
    const preventDefault = vi.fn();
    act(() => input(renderer).props.onKeyDown({ shiftKey: false, preventDefault, ...event }));
    return preventDefault;
  };

  it('leaves the Enter that picks a candidate to the input method, then sends on a plain Enter', () => {
    harness.send.mockReset();
    harness.send.mockResolvedValue({ accepted: true, acceptedAt: 'now' });
    const renderer = mountComposer(() => {}, { running: false });
    act(() => input(renderer).props.onChange({ target: { value: 'ni hao' } }));
    expect(press(renderer, { key: 'Enter', nativeEvent: { isComposing: true } })).not.toHaveBeenCalled();
    // WebKit commits the candidate with an Enter that is no longer composing but carries keyCode 229.
    expect(press(renderer, { key: 'Enter', keyCode: 229, nativeEvent: { isComposing: false, keyCode: 229 } })).not.toHaveBeenCalled();
    expect(harness.send).not.toHaveBeenCalled();
    expect(input(renderer).props.value).toBe('ni hao');
    press(renderer, { key: 'Enter', nativeEvent: { isComposing: false, keyCode: 13 } });
    expect(harness.send).toHaveBeenCalledWith({ sessionId: 's1', text: 'ni hao' });
    act(() => renderer.unmount());
  });

  it('does not stop the running turn on the Escape that closes the candidate list', () => {
    harness.cancel.mockReset();
    const renderer = mountComposer(() => {}, { running: true });
    press(renderer, { key: 'Escape', nativeEvent: { isComposing: true } });
    expect(harness.cancel).not.toHaveBeenCalled();
    press(renderer, { key: 'Escape', nativeEvent: { isComposing: false } });
    expect(harness.cancel).toHaveBeenCalled();
    act(() => renderer.unmount());
  });
});
