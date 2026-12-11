import type { ReactNode } from 'react';
import { EmptyState, Modal } from '@/design';
import { useVocab } from '@/i18n';
import type { AgendaSettingsPatch } from './agenda-types';
import type { ChoiceOption } from './agenda-field-kit';
import { AgendaEditorPanel } from './AgendaEditorPanel';
import { AgendaListView } from './AgendaListView';
import { AgendaMonthView } from './AgendaMonthView';
import { AgendaToolbar } from './AgendaToolbar';
import type { AgendaController } from './useAgendaController';

// The desktop agenda: a large sheet with the month grid or the list, and a side panel on the
// right for the editor (or the ICS import), so editing never stacks a second dialog.

export const AGENDA_PANEL_WIDTH = 360;

export interface AgendaModalProps {
  agenda: AgendaController;
  projectOptions: ChoiceOption<string>[];
  editorProjects: ChoiceOption<string>[];
  importPanel: ReactNode | null;
  onSaveSettings: (patch: AgendaSettingsPatch) => void;
  onImport?: () => void;
  /** Closes the import panel (Escape). */
  onCloseImport?: () => void;
  onExport: () => void;
  onOpenSession: (sessionId: string) => void;
  onClose: () => void;
}

function Calendar({ agenda }: { agenda: AgendaController }) {
  const L = useVocab();
  if (agenda.loadFailed && !agenda.data) return <EmptyState title={L.agLoadFailed} className="h-full" />;
  if (agenda.view === 'month') {
    return <AgendaMonthView grid={agenda.grid} days={agenda.days} weekStart={agenda.weekStart} displayZone={agenda.displayZone}
      selectedKey={agenda.selectedKey} onOpen={agenda.openOccurrence} onNew={agenda.newOn} onToggleDone={agenda.toggleDone} />;
  }
  return <AgendaListView sections={agenda.sections} displayZone={agenda.displayZone} now={agenda.now} selectedKey={agenda.selectedKey}
    projectLabel={(id) => (agenda.projectFilter ? undefined : id)} onOpen={agenda.openOccurrence} onToggleDone={agenda.toggleDone} />;
}

function SidePanel({ props }: { props: AgendaModalProps }) {
  const { agenda } = props;
  const panel = agenda.editor.state
    ? <AgendaEditorPanel editor={agenda.editor} projects={props.editorProjects} settings={agenda.settings}
      pending={agenda.mutations.pending} variant="desktop" onOpenSession={props.onOpenSession} />
    : props.importPanel;
  if (!panel) return null;
  return (
    <aside style={{ width: AGENDA_PANEL_WIDTH, flex: 'none', minHeight: 0, borderLeft: '1px solid var(--proto-line-2)', display: 'flex', flexDirection: 'column' }}>
      {panel}
    </aside>
  );
}

export function AgendaModal(props: AgendaModalProps): JSX.Element {
  const L = useVocab();
  const { agenda } = props;
  // Escape closes the side panel first, the sheet second.
  const onEscape = (event: KeyboardEvent) => {
    const editor = agenda.editor;
    const close = editor.state ? (editor.state.prompt ? editor.dismissPrompt : editor.close) : props.importPanel ? props.onCloseImport : undefined;
    if (!close) return;
    event.preventDefault();
    close();
  };
  return (
    <Modal open chrome="bare" title={L.agTitle} onOpenChange={(open) => { if (!open) props.onClose(); }} onEscapeKeyDown={onEscape}
      contentDataAttributes={{ 'data-agenda-modal': true }}
      contentStyle={{
        position: 'fixed', left: '50%', top: '50%', transform: 'translate(-50%,-50%)', width: 1080, maxWidth: '96vw',
        height: '80vh', minHeight: 520, maxHeight: 'calc(100dvh - 40px)', display: 'flex', flexDirection: 'column',
        background: 'var(--material-overlay-bg)', backdropFilter: 'var(--glass-filter)', WebkitBackdropFilter: 'var(--glass-filter)',
        borderRadius: 'var(--r-float)', boxShadow: 'var(--material-overlay-shadow)', overflow: 'hidden',
        animation: 'cxmodal .26s cubic-bezier(.22,1,.36,1)',
      }}
      bodyStyle={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
      <AgendaToolbar agenda={agenda} projectOptions={props.projectOptions} onSaveSettings={props.onSaveSettings}
        onImport={props.onImport} onExport={props.onExport} onClose={props.onClose} />
      <div style={{ flex: 1, minHeight: 0, display: 'flex' }}>
        <div style={{ flex: 1, minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column', padding: agenda.view === 'month' ? '10px 12px 12px' : '0 8px' }}>
          <Calendar agenda={agenda} />
        </div>
        <SidePanel props={props} />
      </div>
    </Modal>
  );
}
