import { useCallback, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { defineModal } from '@/design/modal-registry';
import { useVocab } from '@/i18n';
import { useTRPCClient } from '@/lib/trpc';
import { useCurrentProject } from '@/features/projects/CurrentProjectProvider';
import { useSelectedSession } from '@/features/session/state/SelectedSessionProvider';
import { AgendaModal } from './AgendaModal';
import { AgendaImportSurface } from './AgendaImportPanel';
import { useAgendaErrorToast } from './useAgendaErrorToast';
import { useAgendaController, type AgendaFocus } from './useAgendaController';
import { useAgendaExport } from './useAgendaIcs';
import { useAgendaProjects } from './useAgendaProjects';

// The desktop agenda sheet, declared on the modal registry and mounted by shell/ShellModals.
// `open()` shows this month; `open({ itemId })` (a reminder click) opens that item's editor.

type AgendaModalRequest = { seq: number; focus: AgendaFocus | null };

const agendaModal = defineModal<AgendaModalRequest>('agenda');

let nextSeq = 0;

export function useAgendaModal(): { open: (focus?: AgendaFocus) => void } {
  const { open } = agendaModal.useModalActions();
  return useMemo(() => ({ open: (focus?: AgendaFocus) => open({ seq: ++nextSeq, focus: focus ?? null }) }), [open]);
}

/** Opening a session from an item closes the sheet and shows it in the workbench. */
function useOpenSession(onClose: () => void): (sessionId: string) => void {
  const client = useTRPCClient();
  const navigate = useNavigate();
  const { setCurrentProject } = useCurrentProject();
  const { setSelectedSession } = useSelectedSession();
  return useCallback((sessionId: string) => {
    void client.sessions.get.query({ sessionId }).catch(() => null).then((session) => {
      if (session?.projectId) setCurrentProject(session.projectId);
      setSelectedSession(sessionId);
      onClose();
      navigate('/workbench');
    });
  }, [client, navigate, onClose, setCurrentProject, setSelectedSession]);
}

function AgendaSurface({ request, onClose }: { request: AgendaModalRequest; onClose: () => void }) {
  const L = useVocab();
  const onError = useAgendaErrorToast();
  const projects = useAgendaProjects();
  const agenda = useAgendaController({ initialView: 'month', projectId: projects.current, focus: request.focus, onError });
  const exportIcs = useAgendaExport();
  const openSession = useOpenSession(onClose);
  const [importing, setImporting] = useState(false);
  const importPanel = importing
    ? <AgendaImportSurface projects={projects.editorOptions} variant="desktop" onError={onError} onClose={() => setImporting(false)} />
    : null;
  return (
    <AgendaModal agenda={agenda} projectOptions={projects.filterOptions} editorProjects={projects.editorOptions} importPanel={importPanel}
      onSaveSettings={(patch) => { agenda.mutations.updateSettings(patch).catch((error) => onError(L.agSaveFailed, error)); }}
      onImport={() => { agenda.editor.close(); setImporting(true); }} onCloseImport={() => setImporting(false)}
      onExport={() => exportIcs(agenda.projectFilter || undefined)} onOpenSession={openSession} onClose={onClose} />
  );
}

export function AgendaModalHost(): JSX.Element | null {
  const { payload, close } = agendaModal.useModal();
  if (!payload) return null;
  return <AgendaSurface key={payload.seq} request={payload} onClose={close} />;
}
