import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import type { SessionInfo } from '@cortex-agent/ui-contract';
import { en, LangProvider, zh } from '@/i18n';
import { TeamCapsule, TeamRosterList, workerDotStyle } from './TeamRoster';
import { HeaderCapsuleFitContext } from '@/features/session/rail/ActivityChip';
import { teamContext } from './worker-groups';
import {
  pendingQuestionText, teamRoster, teamSummaryText, workerAgeText, workerDoing, workerStatusText,
} from './worker-roster';
import { ChatHeader } from '@/features/workbench/chat/ChatHeader';

const questions = vi.hoisted(() => ({ current: {} as Record<string, string> }));
vi.mock('./useWorkerQuestions', () => ({ useWorkerQuestions: () => questions.current }));
vi.mock('@/features/notes/NotesProvider', () => ({
  useNotes: () => ({ isOpen: false, open: vi.fn(), close: vi.fn(), copy: { title: 'Notes' }, vm: { activeCount: 0 } }),
}));
vi.mock('@/design/dock-intake', () => ({
  useDockIntake: () => ({ canDock: false, active: false, activeKind: null, openWeb: vi.fn() }),
}));
vi.mock('@/features/workbench/chat/ChatSessionMenu', () => ({ ChatSessionMenu: () => null }));

const session = (sessionId: string, over: Partial<SessionInfo> = {}): SessionInfo =>
  ({
    sessionId,
    projectId: 'atlas',
    label: 'session ' + sessionId,
    createdAt: '2026-07-15T09:00:00Z',
    lastUsedAt: '2026-07-15T09:00:00Z',
    origin: 'direct',
    teamLeadId: null,
    workerName: null,
    ...over,
  }) as SessionInfo;

const lead = session('lead');
const w1 = session('w1', { teamLeadId: 'lead', workerName: 'bench', running: true });
const w2 = session('w2', { teamLeadId: 'lead', workerName: 'docs', waitingOn: 1 });
// Idle past the fold age (3h) at the pinned clock below; the others last worked an hour before it.
const gone = session('w3', { teamLeadId: 'lead', workerName: 'old', lastUsedAt: '2026-07-15T05:00:00Z' });
const all = [lead, w1, w2, gone];

beforeAll(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(Date.parse('2026-07-15T10:00:00Z')); });
afterAll(() => { vi.useRealTimers(); });

describe('teamContext', () => {
  it('is empty with team mode off, for a draft, or for a session with no team', () => {
    expect(teamContext(false, lead, all)).toEqual({ lead: null, workers: [] });
    expect(teamContext(false, w1, all)).toEqual({ lead: null, workers: [] });
    expect(teamContext(true, null, all)).toEqual({ lead: null, workers: [] });
    expect(teamContext(true, session('solo'), all)).toEqual({ lead: null, workers: [] });
  });

  it('resolves a worker to its lead and a lead to its workers', () => {
    expect(teamContext(true, w1, all)).toEqual({ lead, workers: [] });
    expect(teamContext(true, lead, all).workers.map((w) => w.sessionId)).toEqual(['w1', 'w2', 'w3']);
    // A lead that is not in the list leaves the worker without a breadcrumb.
    expect(teamContext(true, w1, [w1])).toEqual({ lead: null, workers: [] });
  });
});

function render(node: JSX.Element): ReactTestRenderer {
  let r!: ReactTestRenderer;
  act(() => { r = create(<LangProvider>{node}</LangProvider>); });
  return r;
}

const NOW = Date.parse('2026-07-15T10:00:00Z');
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();

describe('worker roster', () => {
  const idle = session('idle', { teamLeadId: 'lead', workerName: 'idle', lastUsedAt: ago(12) });
  const run = session('run', { teamLeadId: 'lead', workerName: 'run', running: true, lastUsedAt: ago(4) });
  const you = session('you', { teamLeadId: 'lead', workerName: 'you', running: true, awaitingInput: true });
  const onLead = session('onlead', { teamLeadId: 'lead', workerName: 'onlead', running: true, waitingOnLead: 1 });
  const signal = session('signal', { teamLeadId: 'lead', workerName: 'signal', waitingOn: 2 });

  it('orders active workers running → waiting → idle and keeps inactive ones apart', () => {
    const roster = teamRoster([idle, signal, run, gone, onLead, you], NOW);
    // A worker asking its lead is mid-turn like any other: it sorts, and reads, as running.
    expect(roster.active.map((w) => w.sessionId)).toEqual(['run', 'onlead', 'you', 'signal', 'idle']);
    expect(roster.inactive.map((w) => w.sessionId)).toEqual(['w3']);
  });

  it('summarizes counts and leaves out the zero ones', () => {
    expect(teamSummaryText([run, you, idle, onLead], en)).toBe('4 workers · 3 running');
    expect(teamSummaryText([idle], en)).toBe('1 worker');
    expect(teamSummaryText([run, signal], zh)).toBe('2 个 worker · 1 运行');
  });

  it('says how long a worker has run or idled, and only where the record knows', () => {
    expect(workerStatusText(run, NOW, en, 'en')).toBe('running 4m');
    expect(workerStatusText({ ...run, backgroundRunning: true }, NOW, en, 'en')).toBe('running');
    expect(workerStatusText(idle, NOW, en, 'en')).toBe('idle 12m');
    expect(workerStatusText({ ...idle, lastUsedAt: '' }, NOW, en, 'en')).toBe('idle');
    expect(workerStatusText(you, NOW, en, 'en')).toMatch(/^running /);
    expect(workerStatusText(onLead, NOW, en, 'en')).toMatch(/^running /);
    // Only a session without a lead can wait on the user.
    expect(workerStatusText(session('solo', { awaitingInput: true }), NOW, en, 'en')).toBe('needs you');
    expect(workerStatusText(signal, NOW, en, 'en')).toBe('waiting');
    expect(workerStatusText(run, NOW, zh, 'zh')).toBe('运行中 4分钟');
  });

  it('keeps only the span for the row\'s trailing slot, and nothing where the status has none', () => {
    expect(workerAgeText(run, NOW, 'en')).toBe('4m');
    expect(workerAgeText({ ...run, backgroundRunning: true }, NOW, 'en')).toBeNull();
    expect(workerAgeText(idle, NOW, 'en')).toBe('12m');
    expect(workerAgeText({ ...idle, lastUsedAt: '' }, NOW, 'en')).toBeNull();
    expect(workerAgeText(you, NOW, 'en')).toBe(workerStatusText(you, NOW, en, 'en').replace(/^running /, ''));
    expect(workerAgeText(session('solo', { awaitingInput: true }), NOW, 'en')).toBeNull();
    expect(workerAgeText(signal, NOW, 'en')).toBeNull();
    expect(workerAgeText(run, NOW, 'zh')).toBe('4分钟');
  });

  it('describes the work: question, then current task while running, then brief, then a distinct label', () => {
    const todos = { items: [], total: 2, completed: 1, activeLabel: 'Running the sweep', updatedAt: 0 };
    const briefed = { ...run, todos, workerBrief: 'Sweep the grasp set', label: 'run' };
    expect(workerDoing(briefed, 'Asks: Which seed?')).toBe('Asks: Which seed?');
    expect(workerDoing(briefed, null)).toBe('Running the sweep');
    expect(workerDoing({ ...briefed, running: false }, null)).toBe('Sweep the grasp set');
    expect(workerDoing({ ...idle, label: 'idle' }, null)).toBeNull();
    expect(workerDoing({ ...idle, label: 'Renamed by hand' }, null)).toBe('Renamed by hand');
  });

  it('reads the pending question, or the plan title', () => {
    const ask = { requestId: 'r', blocking: true, questions: [{ question: 'Keep the 60 min timeout?', header: '', options: [], multiSelect: false }] };
    expect(pendingQuestionText({ askUser: ask, plan: null }, en)).toBe('Asks: Keep the 60 min timeout?');
    expect(pendingQuestionText({ askUser: null, plan: { requestId: 'p', planContent: '\n# Port the adapter\nsteps', planFilePath: null } }, en))
      .toBe('Plan: Port the adapter');
    expect(pendingQuestionText(null, en)).toBeNull();
  });
});

describe('TeamCapsule', () => {
  beforeEach(() => {
    vi.stubGlobal('window', { addEventListener: vi.fn(), removeEventListener: vi.fn() });
    questions.current = {};
  });
  afterEach(() => vi.unstubAllGlobals());

  const capsule = (r: ReactTestRenderer) => r.root.findAll((n) => n.type === 'button' && n.props['data-team-capsule'] !== undefined);
  const rows = (r: ReactTestRenderer) => r.root.findAll((n) => n.type === 'button' && n.props['data-worker-row'] !== undefined);
  const text = (r: ReactTestRenderer) => JSON.stringify(r.toJSON());

  it('renders nothing without an active worker', () => {
    expect(render(<TeamCapsule workers={[]} onOpen={vi.fn()} />).toJSON()).toBeNull();
    expect(render(<TeamCapsule workers={[gone]} onOpen={vi.fn()} />).toJSON()).toBeNull();
  });

  it('stacks at most six dots, attention first, beside the summary, and never in amber', () => {
    const many = Array.from({ length: 7 }, (_, i) => session(`m${i}`, { teamLeadId: 'lead', workerName: `m${i}` }));
    const asking = session('ask', { teamLeadId: 'lead', workerName: 'ask', running: true, awaitingInput: true });
    const r = render(<TeamCapsule workers={[...many, w1, asking]} onOpen={vi.fn()} />);
    const stack = r.root.findByProps({ 'data-worker-stack': '' });
    const dots = stack.findAllByType('span').filter((n) => n !== stack);
    expect(dots).toHaveLength(6);
    expect(dots.slice(0, 2).map((d) => d.props.style.background)).toEqual(['var(--proto-accent)', 'var(--proto-accent)']);
    expect(dots.some((d) => d.props.style.background === 'var(--proto-amber)')).toBe(false);
    expect(text(r)).toContain('9 workers');
    expect(text(r)).not.toContain('needs you');
    expect(r.root.findAll((n) => n.props['data-team-panel'] !== undefined)).toHaveLength(0);
    act(() => r.unmount());
  });

  it('opens the panel with one row per worker, opens a worker and closes', () => {
    const onOpen = vi.fn();
    const asking = session('ask', { teamLeadId: 'lead', workerName: 'ask', awaitingInput: true });
    questions.current = { ask: 'Asks: Which seed?' };
    const r = render(<TeamCapsule workers={[w2, w1, asking, gone]} onOpen={onOpen} />);
    act(() => capsule(r)[0].props.onClick({ stopPropagation: vi.fn() }));
    expect(capsule(r)[0].props['aria-expanded']).toBe(true);
    expect(rows(r).map((n) => n.props['data-worker-row'])).toEqual(['w1', 'w2', 'ask']);
    expect(text(r)).toContain('Team · 3');
    expect(text(r)).toContain('Asks: Which seed?');
    act(() => rows(r)[0].props.onClick());
    expect(onOpen).toHaveBeenCalledWith('w1');
    expect(r.root.findAll((n) => n.props['data-team-panel'] !== undefined)).toHaveLength(0);
    act(() => r.unmount());
  });

  it('shares the activity strip\'s capsule, in the UI face, with no chevron', () => {
    const r = render(<TeamCapsule workers={[w1, w2]} onOpen={vi.fn()} />);
    const el = capsule(r)[0];
    expect(el.props.style.height).toBe(28);
    expect(el.props.style.border).toBe('1px solid var(--proto-line)');
    expect(el.props.style.borderRadius).toBe('var(--r-pill)');
    expect(el.props.style.font).toContain('var(--font-ui)');
    expect(el.findAllByType('svg')).toHaveLength(0);
    act(() => el.props.onClick({ stopPropagation: vi.fn() }));
    expect(capsule(r)[0].props.style.border).toBe('1px solid var(--proto-line-3)');
    act(() => r.unmount());
  });

  it('shows how long in a row\'s trailing slot and leaves the state to its dot', () => {
    const r = render(<TeamCapsule workers={[w1, w2]} onOpen={vi.fn()} />);
    act(() => capsule(r)[0].props.onClick({ stopPropagation: vi.fn() }));
    const [running, waiting] = rows(r);
    const meta = (row: typeof running) => row.findAll((n) => n.type === 'span' && n.props['data-worker-status'] !== undefined)[0];
    expect(meta(running).props['data-worker-status']).toBe('running');
    expect(meta(running).children.join('')).toBe('1h');
    expect(meta(waiting).children).toHaveLength(0);
    // The status words are not lost: they stay in the tooltip and in the row's accessible text.
    expect(running.props.title).toBe('bench · running 1h');
    expect(running.findByProps({ className: 'sr-only' }).children.join('')).toBe(' · running 1h');
    expect(waiting.findByProps({ className: 'sr-only' }).children.join('')).toBe(' · waiting');
    expect(meta(running).props.style.font ?? '').not.toMatch(/Plex/);
    act(() => r.unmount());
  });

  it('gives an idle worker a light hollow ring in the stack and no dot at all in its row', () => {
    const idle = session('quiet', { teamLeadId: 'lead', workerName: 'quiet' });
    expect(workerDotStyle(idle)).toMatchObject({ background: 'transparent', border: expect.stringContaining('solid') });
    const r = render(<TeamCapsule workers={[w1, idle]} onOpen={vi.fn()} />);
    const stack = r.root.findByProps({ 'data-worker-stack': '' });
    expect(stack.findAllByType('span').filter((n) => n !== stack)).toHaveLength(2);
    act(() => capsule(r)[0].props.onClick({ stopPropagation: vi.fn() }));
    const quiet = rows(r).find((n) => n.props['data-worker-row'] === 'quiet')!;
    expect(quiet.findAll((n) => n.props['data-worker-dot'] !== undefined)).toHaveLength(0);
    expect(quiet.props.title).toContain('idle');
    const busy = rows(r).find((n) => n.props['data-worker-row'] === 'w1')!;
    expect(busy.findAll((n) => n.props['data-worker-dot'] !== undefined)).toHaveLength(1);
    act(() => r.unmount());
  });

  it('folds to its dots and a worker count when the header runs short, keeping the summary in its tooltip', () => {
    const r = render(
      <HeaderCapsuleFitContext.Provider value={{ board: 'compact', team: 'compact' }}>
        <TeamCapsule workers={[w1, w2]} onOpen={vi.fn()} />
      </HeaderCapsuleFitContext.Provider>,
    );
    const el = capsule(r)[0];
    expect(el.props['data-compact']).toBe('true');
    expect(el.findByProps({ 'data-team-count': 2 }).children.join('')).toBe('2');
    const visible = (n: typeof el): string => n.children.map((c) => (typeof c === 'string' ? c : visible(c))).join('');
    expect(visible(el)).toBe('2');
    expect(el.props.title).toBe('Workers · 2 workers · 1 running');
    act(() => r.unmount());
  });

  it('opens the inactive fold and counts it in the title when no worker is active', () => {
    const r = render(<TeamRosterList roster={teamRoster([gone])} questions={{}} touch onOpen={vi.fn()} />);
    const toggle = r.root.findByProps({ 'data-team-inactive': '' });
    expect(toggle.props['aria-expanded']).toBe(true);
    expect(toggle.props.style.minHeight).toBe(44);
    expect(text(r)).toContain('Team · 1');
    expect(rows(r).map((n) => n.props['data-worker-row'])).toEqual(['w3']);
    act(() => r.unmount());
  });

  it('folds inactive workers at the bottom until asked', () => {
    const onOpen = vi.fn();
    const r = render(<TeamCapsule workers={[w1, gone]} onOpen={onOpen} />);
    act(() => capsule(r)[0].props.onClick({ stopPropagation: vi.fn() }));
    const toggle = r.root.findByProps({ 'data-team-inactive': '' });
    expect(text(r)).toContain('Inactive 1');
    expect(rows(r).map((n) => n.props['data-worker-row'])).toEqual(['w1']);
    act(() => toggle.props.onClick());
    expect(rows(r).map((n) => n.props['data-worker-row'])).toEqual(['w1', 'w3']);
    act(() => rows(r)[1].props.onClick());
    expect(onOpen).toHaveBeenCalledWith('w3');
    act(() => r.unmount());
  });
});

describe('ChatHeader lead breadcrumb', () => {
  const header = (parent?: { title: string; onSelect: () => void } | null) => (
    <ChatHeader title="Worker" running={false} projectName="atlas" backendSessionId={null}
      metadataSession={null} parent={parent} />
  );

  it('is absent without a parent', () => {
    const r = render(header(null));
    expect(r.root.findAll((n) => n.props['data-lead-crumb'] !== undefined && n.type === 'button')).toHaveLength(0);
    act(() => r.unmount());
  });

  it('names the lead before the title and selects it on click', () => {
    const onSelect = vi.fn();
    const r = render(header({ title: 'Plan the port', onSelect }));
    const crumb = r.root.findByProps({ 'data-lead-crumb': '' });
    expect(crumb.props.title).toBe('Open lead session · Plan the port');
    expect(crumb.props.style.color).toBe('var(--proto-muted)');
    act(() => crumb.props.onClick());
    expect(onSelect).toHaveBeenCalledOnce();
    act(() => r.unmount());
  });

  it('leads the 15/600 title with the project as plain muted text', () => {
    const r = render(header(null));
    const crumb = r.root.findByProps({ 'data-project-crumb': '' });
    expect(crumb.props.style.color).toBe('var(--proto-muted)');
    expect(crumb.props.style.background).toBeUndefined();
    expect(crumb.findAllByType('svg')).toHaveLength(0);
    expect(crumb.children[0]).toBe('atlas');
    const title = r.root.findAll((n) => n.type === 'div' && n.children.join('') === 'Worker')[0];
    expect(title.props.style).toMatchObject({ fontSize: 15, fontWeight: 600 });
    act(() => r.unmount());
  });
});
