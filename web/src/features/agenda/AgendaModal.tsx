import type { ReactNode } from 'react';
import { EmptyState, Modal } from '@/design';
import { useVocab } from '@/i18n';
import type { ChoiceOption } from './agenda-field-kit';
import { AgendaEditorPanel } from './AgendaEditorPanel';
import { AgendaListView } from './AgendaListView';
import { AgendaMonthView } from './AgendaMonthView';
import { AgendaTaskView } from './AgendaTaskView';
import { AgendaToolbar } from './AgendaToolbar';
import type { AgendaController } from './useAgendaController';

// The desktop agenda: a large sheet with the month grid, the list or the tasks, and a side panel on
// the right for the editor (or the ICS import, or the settings), so editing never stacks a second
// dialog.

export const AGENDA_PANEL_WIDTH = 380;

export interface AgendaModalProps {
  agenda: AgendaController;
  projectOptions: ChoiceOption<string>[];
  editorProjects: ChoiceOption<string>[];
  /** The import or settings panel, shown while the editor is closed. */
  sidePanel: ReactNode | null;
  onImport?: () => void;
  onSettings: () => void;
  /** Closes the import or settings panel (Escape). */
  onCloseSide?: () => void;
  onExport: () => void;
  onOpenSession: (sessionId: string) => void;
  onClose: () => void;
}

function Calendar({ agenda }: { agenda: AgendaController }) {
  const L = useVocab();
  if (agenda.loadFailed && !agenda.data) return <EmptyState title={L.agLoadFailed} className="h-full" />;
  if (agenda.view === 'tasks') return <AgendaTaskView agenda={agenda} />;
  if (agenda.view === 'month') {
    return <AgendaMonthView grid={agenda.grid} days={agenda.days} weekStart={agenda.weekStart} displayZone={agenda.displayZone}
      selectedKey={agenda.selectedKey} onOpen={agenda.openOccurrence} onNew={agenda.newOn} onToggleDone={agenda.toggleDone} />;
  }
  return <AgendaListView agenda={agenda} projectLabel={(id) => (agenda.projectFilter ? undefined : id)} />;
}

function SidePanel({ props }: { props: AgendaModalProps }) {
  const { agenda } = props;
  const panel = agenda.editor.state
    ? <AgendaEditorPanel editor={agenda.editor} projects={props.editorProjects} settings={agenda.settings}
      pending={agenda.mutations.pending} variant="desktop" onOpenSession={props.onOpenSession} />
    : props.sidePanel;
  if (!panel) return null;
  return (
    <aside style={{ width: AGENDA_PANEL_WIDTH, flex: 'none', minHeight: 0, borderLeft: '1px solid var(--proto-line-2)', display: 'flex', flexDirection: 'column' }}>
      {panel}
    </aside>
  );
}

const SHEET_STYLE = {
  position: 'fixed', left: '50%', top: '50%', transform: 'translate(-50%,-50%)', width: 'clamp(1080px, 70vw, 1600px)', maxWidth: '96vw',
  height: '80vh', minHeight: 520, maxHeight: 'calc(100dvh - 40px)', display: 'flex', flexDirection: 'column',
  background: 'var(--material-overlay-bg)', backdropFilter: 'var(--glass-filter)', WebkitBackdropFilter: 'var(--glass-filter)',
  borderRadius: 'var(--r-float)', boxShadow: 'var(--material-overlay-shadow)', overflow: 'hidden',
  animation: 'cxmodal .26s cubic-bezier(.22,1,.36,1)',
} as const;

/** Escape closes the side panel first (a scope question before the editor), the sheet second. */
function useEscape(props: AgendaModalProps) {
  return (event: KeyboardEvent) => {
    const editor = props.agenda.editor;
    const close = editor.state ? (editor.state.prompt ? editor.dismissPrompt : editor.close) : props.sidePanel ? props.onCloseSide : undefined;
    if (!close) return;
    event.preventDefault();
    close();
  };
}

export function AgendaModal(props: AgendaModalProps): JSX.Element {
  const L = useVocab();
  const { agenda } = props;
  return (
    <Modal open chrome="bare" title={L.agTitle} onOpenChange={(open) => { if (!open) props.onClose(); }} onEscapeKeyDown={useEscape(props)}
      contentDataAttributes={{ 'data-agenda-modal': true }} contentStyle={SHEET_STYLE}
      bodyStyle={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
      <AgendaToolbar agenda={agenda} projectOptions={props.projectOptions} onSettings={props.onSettings}
        onImport={props.onImport} onExport={props.onExport} onClose={props.onClose} />
      <div style={{ flex: 1, minHeight: 0, display: 'flex' }}>
        <div style={{ flex: 1, minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column', padding: agenda.view === 'month' ? '4px 12px 12px' : 0 }}>
          <Calendar agenda={agenda} />
        </div>
        <SidePanel props={props} />
      </div>
    </Modal>
  );
}
