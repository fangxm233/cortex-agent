import { useCallback, useEffect, useMemo, useState } from 'react';
import { useLang, useVocab } from '@/i18n';
import { deviceTimeZone, parseDateKey, zonedDateKey } from '@/lib/zoned-time';
import { useNowTick } from '@/lib/useNowTick';
import type { AgendaOccurrenceInfo, AgendaScope } from './agenda-types';
import {
  dateRange, gridWindow, groupByDay, listSections, listWindow, monthGrid, monthOf, occurrenceKey, shiftMonth, weekStartFor,
  type GridDay, type ListSection, type MonthCursor, type WeekStart,
} from './agenda-vm';
import { useAgendaEditor, type AgendaEditor } from './useAgendaEditor';
import { useAgendaItem, useAgendaList, useAgendaMutations, useAgendaSettings, type AgendaMutations } from './useAgendaResource';
import type { AgendaListResult, AgendaSettings } from './agenda-types';

// One agenda surface's state: which month and view, the project filter, the data for that window,
// and the editor. Shared by the desktop modal and the mobile screen.

export type AgendaView = 'month' | 'list';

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
  cursor: MonthCursor;
  shift: (delta: number) => void;
  goToday: () => void;
  projectFilter: string;
  setProjectFilter: (projectId: string) => void;
  showDone: boolean;
  setShowDone: (show: boolean) => void;
  displayZone: string;
  weekStart: WeekStart;
  now: number;
  grid: GridDay[];
  days: Map<string, AgendaOccurrenceInfo[]>;
  sections: ListSection[];
  data: AgendaListResult | undefined;
  loadFailed: boolean;
  settings: AgendaSettings | undefined;
  mutations: AgendaMutations;
  editor: AgendaEditor;
  selectedKey: string | null;
  openOccurrence: (o: AgendaOccurrenceInfo) => void;
  newOn: (date?: string) => void;
  toggleDone: (o: AgendaOccurrenceInfo) => void;
}

function useWindow(view: AgendaView, cursor: MonthCursor, weekStart: WeekStart, zone: string, now: number) {
  const todayKey = zonedDateKey(now, zone);
  const grid = useMemo(() => monthGrid(cursor, weekStart, todayKey), [cursor, weekStart, todayKey]);
  // The list window moves with the day, not the minute: keyed on todayKey, not now.
  const window = useMemo(() => (view === 'month' ? gridWindow(grid) : listWindow(cursor, zone, Date.now())),
    [view, grid, zone, cursor, todayKey]);
  const range = useMemo(() => dateRange(window.first, window.last, zone), [window, zone]);
  return { grid, window, range };
}

function useFocus(focus: AgendaFocus | null | undefined, data: AgendaListResult | undefined, editor: AgendaEditor,
  setCursor: (cursor: MonthCursor) => void) {
  const item = useAgendaItem(focus?.itemId ?? null);
  const [handled, setHandled] = useState<string | null>(null);
  const key = focus ? `${focus.itemId}@${focus.occurrence ?? ''}` : null;
  useEffect(() => {
    if (!focus || !item || handled === key || item.id !== focus.itemId) return;
    const occurrence = data?.occurrences.find((o) => o.itemId === item.id && o.occurrence === focus.occurrence)
      ?? data?.overdue.find((o) => o.itemId === item.id && o.occurrence === focus.occurrence);
    const date = parseDateKey(focus.occurrence || item.start.slice(0, 10));
    if (date) setCursor({ year: date.year, month: date.month });
    editor.open({ mode: 'edit', item, occurrence });
    setHandled(key);
  }, [focus, item, data, handled, key, editor, setCursor]);
}

function useToggleDone(mutations: AgendaMutations, onError: AgendaControllerOptions['onError']) {
  const L = useVocab();
  return useCallback((o: AgendaOccurrenceInfo) => {
    const status = o.status === 'done' ? 'open' : 'done';
    const scoped = o.repeating ? { occurrence: o.occurrence, scope: 'this' as AgendaScope } : {};
    mutations.update({ id: o.itemId, ...scoped, patch: { status } }).catch((error) => onError(L.agSaveFailed, error));
  }, [mutations, onError, L]);
}

function useNavigation(initialView: AgendaView, zone: string) {
  const [view, setView] = useState<AgendaView>(initialView);
  const [cursor, setCursor] = useState<MonthCursor>(() => monthOf(Date.now(), zone));
  const [projectFilter, setProjectFilter] = useState('');
  const [showDone, setShowDone] = useState(false);
  return {
    view, setView, cursor, setCursor, projectFilter, setProjectFilter, showDone, setShowDone,
    shift: (delta: number) => setCursor((c) => shiftMonth(c, delta)),
    goToday: () => setCursor(monthOf(Date.now(), zone)),
  };
}

export function useAgendaController(options: AgendaControllerOptions): AgendaController {
  const zone = useMemo(deviceTimeZone, []);
  const now = useNowTick(true, 60_000);
  const weekStart = weekStartFor(useLang());
  const nav = useNavigation(options.initialView, zone);
  const { grid, window, range } = useWindow(nav.view, nav.cursor, weekStart, zone, now);
  const list = useAgendaList({ ...range, projectId: nav.projectFilter || undefined, includeDone: nav.showDone });
  const settings = useAgendaSettings();
  const mutations = useAgendaMutations();
  const editor = useAgendaEditor({ settings, displayZone: zone, projectId: options.projectId, mutations, onError: options.onError });
  useFocus(options.focus, list.data, editor, nav.setCursor);
  const items = list.data?.items;
  const openOccurrence = useCallback((o: AgendaOccurrenceInfo) => {
    const item = items?.find((candidate) => candidate.id === o.itemId);
    if (item) editor.open({ mode: 'edit', item, occurrence: o });
  }, [items, editor]);
  const target = editor.state?.target;
  return {
    ...nav, displayZone: zone, weekStart, now, grid, data: list.data, loadFailed: list.isError, settings, mutations, editor,
    days: useMemo(() => groupByDay(list.data?.occurrences ?? [], zone, window), [list.data, zone, window]),
    sections: useMemo(() => (list.data ? listSections(list.data, zone, now, window) : []), [list.data, zone, now, window]),
    selectedKey: target?.mode === 'edit' && target.occurrence ? occurrenceKey(target.occurrence) : null,
    openOccurrence,
    newOn: (date) => editor.open({ mode: 'create', date }),
    toggleDone: useToggleDone(mutations, options.onError),
  };
}
