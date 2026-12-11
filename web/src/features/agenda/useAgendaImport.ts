import { useCallback, useRef, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { useToast } from '@/design';
import { fmt, useVocab } from '@/i18n';
import { useTRPC } from '@/lib/trpc';
import type { AgendaImportResult } from './agenda-types';
import { defaultImportForm, importInput, withFile, type ImportForm } from './agenda-import-vm';
import { useInvalidateAgenda } from './useAgendaResource';

// The ICS import panel's state: the form, a dry-run preview of it, then the real import. Any edit
// to the form drops the preview, so what is imported is always what was previewed.

export interface AgendaImport {
  form: ImportForm;
  preview: AgendaImportResult | null;
  pending: boolean;
  change: (form: ImportForm) => void;
  file: (file: File) => void;
  runPreview: () => void;
  confirm: () => void;
}

export function useAgendaImport({ onError, onDone }: {
  onError: (title: string, error: unknown) => void;
  onDone: () => void;
}): AgendaImport {
  const L = useVocab();
  const trpc = useTRPC();
  const { toast } = useToast();
  const invalidate = useInvalidateAgenda();
  const mutation = useMutation(trpc.agenda.importIcs.mutationOptions());
  const [form, setForm] = useState(defaultImportForm);
  const [preview, setPreview] = useState<AgendaImportResult | null>(null);
  // Bumped on every form change so a preview that answers after an edit is dropped.
  const version = useRef(0);
  const change = useCallback((next: ImportForm) => { version.current += 1; setForm(next); setPreview(null); }, []);
  const file = useCallback((picked: File) => {
    void picked.text().then((text) => change(withFile(form, picked.name, text)), (error) => onError(L.agImportFailed, error));
  }, [change, form, onError, L]);
  const run = async (dryRun: boolean) => {
    const input = importInput(form, dryRun);
    if (!input) return;
    const asked = version.current;
    try {
      const result = await mutation.mutateAsync(input);
      if (dryRun) { if (asked === version.current) setPreview(result); return; }
      void invalidate();
      toast({ title: fmt(L.agImportDone, { n: result.created + result.updated }), tone: 'done' });
      onDone();
    } catch (error) {
      onError(L.agImportFailed, error);
    }
  };
  return {
    form, preview, pending: mutation.isPending, change, file,
    runPreview: () => void run(true), confirm: () => void run(false),
  };
}
