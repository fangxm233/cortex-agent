import { useCallback, useEffect, useMemo, useState } from 'react';
import { useLang, useVocab } from '@/i18n';
import { deviceTimeZone, parseDateKey, zonedDateKey } from '@/lib/zoned-time';
import { useNowTick } from '@/lib/useNowTick';
import type { AgendaOccurrenceInfo } from './agenda-types';
import {
  dateRange, doneToggleInput, gridWindow, groupByDay, listJumpFor, listSections, monthGrid, monthOf, monthOfKey, occurrenceKey,
  sameMonth, shiftMonth, weekStartFor, type GridDay, type ListJump, type ListSection, type MonthCursor, type WeekStart,
} from './agenda-vm';
import { useAgendaEditor, type AgendaEditor } from './useAgendaEditor';
import { useAgendaItem, useAgendaList, useAgendaMutations, useAgendaSettings, type AgendaMutations } from './useAgendaResource';
import { useAgendaMemos, type AgendaMemos } from './useAgendaMemos';
import { useAgendaTimeline, type AgendaTimeline, type ListRequest } from './useAgendaTimeline';
import type { AgendaItemInfo, AgendaListResult, AgendaSettings } from './agenda-types';

// One agenda surface's state: which month and view, the project filter, the data, and the editor.
// The month view reads one grid query; the list reads the continuous timeline, which scrolls on
// the jumps navigation asks for (Today, ‹ ›, switching views, the overdue bar); the Memos tab reads
// the undated memos. Shared by the desktop modal and the mobile screen.

export type AgendaView = 'month' | 'list' | 'memos';

export interface AgendaFocus {
  itemId: string;
  occurrence?: string;
}

export interface AgendaControllerOptions {
  initialView: AgendaView;
  projectId?: string;
  focus?: AgendaFocus | null;
  onError: (title: string, error: unknown) => void;
}

export interface AgendaController {
  view: AgendaView;
  setView: (view: AgendaView) => void;
  /** The month shown: the grid's, or in the list the one at the top of the scroll. */
  cursor: MonthCursor;
  shift: (delta: number) => void;
  goToday: () => void;
  /** The list's scroll requests and its report of the month it has scrolled to. */
  listRequest: ListRequest;
  jumpTo: (jump: ListJump) => void;
  followMonth: (month: MonthCursor) => void;
  projectFilter: string;
  setProjectFilter: (projectId: string) => void;
  showDone: boolean;
  setShowDone: (show: boolean) => void;
  displayZone: string;
  weekStart: WeekStart;
  now: number;
  /** The month view: the grid, its days, and (on the phone) its sections under the grid. */
  grid: GridDay[];
  days: Map<string, AgendaOccurrenceInfo[]>;
  sections: ListSection[];
  timeline: AgendaTimeline;
  memos: AgendaMemos;
  data: AgendaListResult | undefined;
  loadFailed: boolean;
  settings: AgendaSettings | undefined;
  mutations: AgendaMutations;
  editor: AgendaEditor;
  selectedKey: string | null;
  openOccurrence: (o: AgendaOccurrenceInfo) => void;
  openMemo: (memo: AgendaItemInfo) => void;
  /** The memo open in the editor, highlighted in the Memos tab. */
  selectedMemoId: string | null;
  /** A new item: on `date`, or a memo in the Memos tab. */
  newOn: (date?: string) => void;
  toggleDone: (o: AgendaOccurrenceInfo) => void;
}

function useMonthWindow(cursor: MonthCursor, weekStart: WeekStart, zone: string, now: number) {
  const todayKey = zonedDateKey(now, zone);
  const grid = useMemo(() => monthGrid(cursor, weekStart, todayKey), [cursor, weekStart, todayKey]);
  const window = useMemo(() => gridWindow(grid), [grid]);
  const range = useMemo(() => dateRange(window.first, window.last, zone), [window, zone]);
  return { grid, window, range };
}

function useFocus(focus: AgendaFocus | null | undefined, data: AgendaListResult | undefined, editor: AgendaEditor,
  reveal: (date: string) => void, showMemos: () => void) {
  const item = useAgendaItem(focus?.itemId ?? null);
  const [handled, setHandled] = useState<string | null>(null);
  const key = focus ? `${focus.itemId}@${focus.occurrence ?? ''}` : null;
  useEffect(() => {
    if (!focus || !item || handled === key || item.id !== focus.itemId) return;
    const occurrence = data?.occurrences.find((o) => o.itemId === item.id && o.occurrence === focus.occurrence)
      ?? data?.overdue.find((o) => o.itemId === item.id && o.occurrence === focus.occurrence);
    // A memo has no day to scroll to: the Memos tab shows it instead.
    const date = focus.occurrence || item.start?.slice(0, 10);
    if (item.kind === 'memo') showMemos();
    else if (date && parseDateKey(date)) reveal(date);
    editor.open({ mode: 'edit', item, occurrence });
    setHandled(key);
  }, [focus, item, data, handled, key, editor, reveal, showMemos]);
}

function useToggleDone(mutations: AgendaMutations, onError: AgendaControllerOptions['onError']) {
  const L = useVocab();
  return useCallback((o: AgendaOccurrenceInfo) => {
    mutations.update(doneToggleInput(o)).catch((error) => onError(L.agSaveFailed, error));
  }, [mutations, onError, L]);
}

function useListRequest() {
  const [request, setRequest] = useState<ListRequest>({ jump: { kind: 'today' }, seq: 0 });
  const jumpTo = useCallback((jump: ListJump) => setRequest((current) => ({ jump, seq: current.seq + 1 })), []);
  return { request, jumpTo };
}

function useNavigation(initialView: AgendaView, zone: string) {
  const [view, setViewState] = useState<AgendaView>(initialView);
  const [cursor, setCursor] = useState<MonthCursor>(() => monthOf(Date.now(), zone));
  const [projectFilter, setProjectFilter] = useState('');
  const [showDone, setShowDone] = useState(false);
  const { request, jumpTo } = useListRequest();
  const thisMonth = () => monthOf(Date.now(), zone);
  const showMonth = (month: MonthCursor) => {
    setCursor(month);
    if (view === 'list') jumpTo({ kind: 'month', month });
  };
  return {
    view, cursor, projectFilter, setProjectFilter, showDone, setShowDone, listRequest: request, jumpTo,
    // Switching views keeps the month; the list opens on today's group when that month is this one.
    setView: (next: AgendaView) => { setViewState(next); if (next === 'list') jumpTo(listJumpFor(cursor, thisMonth())); },
    shift: (delta: number) => showMonth(shiftMonth(cursor, delta)),
    goToday: () => { setCursor(thisMonth()); jumpTo({ kind: 'today' }); },
    followMonth: useCallback((month: MonthCursor) => setCursor((c) => (sameMonth(c, month) ? c : month)), []),
    reveal: useCallback((date: string) => { setCursor(monthOfKey(date)); jumpTo({ kind: 'date', date }); }, [jumpTo]),
    showMemos: useCallback(() => setViewState('memos'), []),
  };
}

function useAgendaData(nav: ReturnType<typeof useNavigation>, zone: string, weekStart: WeekStart, now: number) {
  const month = useMonthWindow(nav.cursor, weekStart, zone, now);
  const filter = { projectId: nav.projectFilter || undefined, includeDone: nav.showDone };
  const list = useAgendaList(nav.view === 'month' ? { ...month.range, ...filter } : null);
  const timeline = useAgendaTimeline({ enabled: nav.view === 'list', zone, now, request: nav.listRequest, ...filter });
  const inList = nav.view === 'list';
  return {
    grid: month.grid, timeline,
    data: inList ? timeline.merged : list.data,
    loadFailed: inList ? timeline.loadFailed : list.isError,
    days: useMemo(() => groupByDay(list.data?.occurrences ?? [], zone, month.window), [list.data, zone, month.window]),
    sections: useMemo(() => (list.data ? listSections(list.data, zone, now, month.window) : []), [list.data, zone, now, month.window]),
  };
}

export function useAgendaController(options: AgendaControllerOptions): AgendaController {
  const zone = useMemo(deviceTimeZone, []);
  const now = useNowTick(true, 60_000);
  const weekStart = weekStartFor(useLang());
  const { reveal, showMemos, ...nav } = useNavigation(options.initialView, zone);
  const agendaData = useAgendaData({ reveal, showMemos, ...nav }, zone, weekStart, now);
  const settings = useAgendaSettings();
  const mutations = useAgendaMutations();
  const editor = useAgendaEditor({ settings, displayZone: zone, projectId: options.projectId, mutations, onError: options.onError });
  const inMemos = nav.view === 'memos';
  const memos = useAgendaMemos({ enabled: inMemos, projectFilter: nav.projectFilter, mutations, onError: options.onError });
  useFocus(options.focus, agendaData.data, editor, reveal, showMemos);
  const items = agendaData.data?.items;
  const openOccurrence = useCallback((o: AgendaOccurrenceInfo) => {
    const item = items?.find((candidate) => candidate.id === o.itemId);
    if (item) editor.open({ mode: 'edit', item, occurrence: o });
  }, [items, editor]);
  const target = editor.state?.target;
  return {
    ...nav, ...agendaData, displayZone: zone, weekStart, now, settings, mutations, editor, memos,
    loadFailed: inMemos ? memos.loadFailed : agendaData.loadFailed,
    selectedKey: target?.mode === 'edit' && target.occurrence ? occurrenceKey(target.occurrence) : null,
    selectedMemoId: target?.mode === 'edit' && target.item.kind === 'memo' ? target.item.id : null,
    openOccurrence,
    openMemo: useCallback((memo: AgendaItemInfo) => editor.open({ mode: 'edit', item: memo }), [editor]),
    newOn: (date) => editor.open(inMemos ? { mode: 'create', kind: 'memo' } : { mode: 'create', date }),
    toggleDone: useToggleDone(mutations, options.onError),
  };
}
