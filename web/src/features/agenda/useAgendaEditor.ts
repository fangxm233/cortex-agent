import { useCallback, useMemo, useRef, useState } from 'react';
import { confirmDialog } from '@/design';
import { fmt, useVocab } from '@/i18n';
import type { AgendaItemInfo, AgendaKind, AgendaOccurrenceInfo, AgendaScope, AgendaSettings } from './agenda-types';
import {
  addInput, buildPatch, changedFields, formErrors, formFromItem, newAgendaForm, saveScopes, seriesPatch,
  type AgendaForm, type FormError,
} from './agenda-form-vm';
import type { AgendaMutations } from './useAgendaResource';

// The editor's state machine, shared by the desktop side panel and the mobile sheet: open on a new
// or existing item, edit the form, and save or delete — asking for a scope first when the target is
// one occurrence of a repeating item.

export type EditorTarget =
  | { mode: 'create'; date?: string; kind?: AgendaKind }
  | { mode: 'edit'; item: AgendaItemInfo; occurrence?: AgendaOccurrenceInfo };

export interface ScopePrompt {
  action: 'save' | 'delete';
  scopes: AgendaScope[];
}

export interface AgendaEditorState {
  target: EditorTarget;
  initial: AgendaForm;
  form: AgendaForm;
  showRequired: boolean;
  prompt: ScopePrompt | null;
}

export interface AgendaEditorOptions {
  settings?: AgendaSettings;
  displayZone: string;
  projectId?: string;
  mutations: AgendaMutations;
  onSaved?: (item: AgendaItemInfo | null) => void;
  onError: (title: string, error: unknown) => void;
}

export interface AgendaEditor {
  state: AgendaEditorState | null;
  errors: FormError[];
  open: (target: EditorTarget) => void;
  close: () => void;
  change: (form: AgendaForm) => void;
  save: (scope?: AgendaScope) => Promise<void>;
  remove: (scope?: AgendaScope) => Promise<void>;
  dismissPrompt: () => void;
  removeWake: () => Promise<void>;
}

function formFor(target: EditorTarget, options: AgendaEditorOptions): AgendaForm {
  if (target.mode === 'edit') return formFromItem(target.item, target.occurrence);
  return newAgendaForm(
    { timeZone: options.displayZone, now: Date.now(), settings: options.settings, projectId: options.projectId },
    { date: target.date, kind: target.kind },
  );
}

/** The occurrence an edit addresses, when the target is one occurrence of a repeating item. */
function repeatingOccurrence(target: EditorTarget): AgendaOccurrenceInfo | undefined {
  return target.mode === 'edit' && target.item.repeat ? target.occurrence : undefined;
}

function updateCall(state: AgendaEditorState, scope: AgendaScope | undefined) {
  const target = state.target as Extract<EditorTarget, { mode: 'edit' }>;
  const occ = repeatingOccurrence(target);
  const patch = buildPatch(state.initial, state.form);
  if (!occ) return { id: target.item.id, patch };
  const scoped = scope === 'all' ? seriesPatch(patch, target.item, occ) : patch;
  return { id: target.item.id, occurrence: occ.occurrence, scope, patch: scoped };
}

function useEditorState() {
  const [state, setState] = useState<AgendaEditorState | null>(null);
  const ref = useRef(state);
  ref.current = state;
  const patch = useCallback((next: Partial<AgendaEditorState>) => {
    setState((prev) => (prev ? { ...prev, ...next } : prev));
  }, []);
  return { state, setState, ref, patch };
}

export function useAgendaEditor(options: AgendaEditorOptions): AgendaEditor {
  const L = useVocab();
  const { state, setState, ref, patch } = useEditorState();
  const opts = useRef(options);
  opts.current = options;
  const errors = useMemo(() => (state ? formErrors(state.form) : []), [state]);

  const open = useCallback((target: EditorTarget) => {
    const form = formFor(target, opts.current);
    setState({ target, initial: form, form, showRequired: false, prompt: null });
  }, [setState]);
  const close = useCallback(() => setState(null), [setState]);
  const finish = useCallback((item: AgendaItemInfo | null) => { setState(null); opts.current.onSaved?.(item); }, [setState]);
  const fail = useCallback((error: unknown, title: string) => { patch({ prompt: null }); opts.current.onError(title, error); }, [patch]);

  const save = useCallback(async (scope?: AgendaScope) => {
    const current = ref.current;
    if (!current) return;
    if (formErrors(current.form).length) { patch({ showRequired: true }); return; }
    const { mutations } = opts.current;
    try {
      if (current.target.mode === 'create') { finish(await mutations.add(addInput(current.form))); return; }
      const changed = changedFields(current.initial, current.form);
      if (!changed.length) { finish(null); return; }
      const occ = repeatingOccurrence(current.target);
      if (occ && !scope) { patch({ prompt: { action: 'save', scopes: saveScopes(current.target.item, changed) } }); return; }
      finish(await mutations.update(updateCall(current, scope)));
    } catch (error) { fail(error, L.agSaveFailed); }
  }, [L, fail, finish, patch, ref]);

  const remove = useCallback(async (scope?: AgendaScope) => {
    const current = ref.current;
    if (!current || current.target.mode !== 'edit') return;
    const { item } = current.target;
    const occ = repeatingOccurrence(current.target);
    if (occ && !scope) { patch({ prompt: { action: 'delete', scopes: ['this', 'following', 'all'] } }); return; }
    if (!occ && !await confirmDialog({ title: fmt(L.agDeleteConfirm, { title: item.title }), confirmLabel: L.agDelete, tone: 'danger' })) return;
    try {
      await opts.current.mutations.remove(occ ? { id: item.id, occurrence: occ.occurrence, scope } : { id: item.id });
      finish(null);
    } catch (error) { fail(error, L.agDeleteFailed); }
  }, [L, fail, finish, patch, ref]);

  const removeWake = useCallback(async () => {
    const current = ref.current;
    if (!current || current.target.mode !== 'edit') return;
    try {
      const item = await opts.current.mutations.update({ id: current.target.item.id, patch: { wake: null } });
      patch({ target: { ...current.target, item } });
    } catch (error) { fail(error, L.agSaveFailed); }
  }, [L, fail, patch, ref]);

  return {
    state, errors, open, close, save, remove, removeWake,
    change: useCallback((form: AgendaForm) => patch({ form }), [patch]),
    dismissPrompt: useCallback(() => patch({ prompt: null }), [patch]),
  };
}
