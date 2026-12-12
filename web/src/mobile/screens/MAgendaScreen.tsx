import { useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useVocab } from '@/i18n';
import { MBottomSheet, MC } from '@/mobile/ui/kit';
import { mobileHeaderBack } from '@/mobile/mobile-navigation';
import { AgendaEditorPanel } from '@/features/agenda/AgendaEditorPanel';
import { AgendaSettingsFields } from '@/features/agenda/AgendaSettingsFields';
import { FieldVariantContext } from '@/features/agenda/agenda-field-kit';
import { AgendaImportSurface } from '@/features/agenda/AgendaImportPanel';
import { useAgendaController, type AgendaController, type AgendaFocus } from '@/features/agenda/useAgendaController';
import { useAgendaExport } from '@/features/agenda/useAgendaIcs';
import { useAgendaErrorToast } from '@/features/agenda/useAgendaErrorToast';
import { useAgendaProjects } from '@/features/agenda/useAgendaProjects';
import { MAgendaView } from './MAgendaView';

type Sheet = 'settings' | 'import' | null;

function useFocusParam(): AgendaFocus | null {
  const [params] = useSearchParams();
  const itemId = params.get('item');
  const occurrence = params.get('occurrence') ?? undefined;
  return useMemo(() => (itemId ? { itemId, occurrence } : null), [itemId, occurrence]);
}

interface MenuEntry { id: string; label: string; checked?: boolean; run: () => void }

function AgendaMenu({ entries, onClose }: { entries: MenuEntry[]; onClose: () => void }) {
  return (
    <>
      <div onClick={onClose} style={{ position: 'absolute', inset: 0, zIndex: 5 }} />
      <div data-agenda-mobile-menu style={{
        position: 'absolute', top: 'calc(env(safe-area-inset-top) + 58px)', right: 12, minWidth: 180, zIndex: 6, overflow: 'hidden',
        background: 'var(--material-overlay-bg)', backdropFilter: MC.glassFilter, WebkitBackdropFilter: MC.glassFilter,
        border: '1px solid var(--panel-translucent-border)', borderRadius: 'var(--r-card)', boxShadow: 'var(--material-overlay-shadow)',
      }}>
        {entries.map((entry, index) => (
          <div key={entry.id} role="menuitem" data-agenda-menu={entry.id} onClick={() => { onClose(); entry.run(); }} style={{
            display: 'flex', alignItems: 'center', gap: 8, padding: '12px 14px', fontSize: 14, color: MC.ink, cursor: 'pointer',
            borderBottom: index < entries.length - 1 ? '1px solid var(--proto-line-2)' : undefined,
          }}>
            <span style={{ flex: 1 }}>{entry.label}</span>
            {entry.checked !== undefined && <span aria-hidden="true" style={{ color: 'var(--proto-accent)', visibility: entry.checked ? 'visible' : 'hidden' }}>✓</span>}
          </div>
        ))}
      </div>
    </>
  );
}

function Sheets({ agenda, sheet, setSheet, projects, onError }: {
  agenda: AgendaController; sheet: Sheet; setSheet: (sheet: Sheet) => void;
  projects: ReturnType<typeof useAgendaProjects>; onError: (title: string, error: unknown) => void;
}) {
  const L = useVocab();
  const navigate = useNavigate();
  const editor = agenda.editor;
  return (
    <>
      {editor.state && <MBottomSheet onClose={editor.close} onBack={editor.state.prompt ? editor.dismissPrompt : editor.close} dimDismiss={false}>
        <AgendaEditorPanel editor={editor} projects={projects.editorOptions} settings={agenda.settings} pending={agenda.mutations.pending}
          variant="mobile" onOpenSession={(sessionId) => navigate(`/m/session/${encodeURIComponent(sessionId)}`)} />
      </MBottomSheet>}
      {sheet === 'settings' && <MBottomSheet onClose={() => setSheet(null)}>
        <div style={{ fontSize: 15, fontWeight: 620, color: MC.ink, marginBottom: 12 }}>{L.agSettings}</div>
        <FieldVariantContext.Provider value="mobile">
          <AgendaSettingsFields settings={agenda.settings}
            onSave={(patch) => { agenda.mutations.updateSettings(patch).catch((error) => onError(L.agSaveFailed, error)); }} />
        </FieldVariantContext.Provider>
      </MBottomSheet>}
      {sheet === 'import' && <MBottomSheet onClose={() => setSheet(null)} dimDismiss={false}>
        <AgendaImportSurface projects={projects.editorOptions} variant="mobile" onError={onError} onClose={() => setSheet(null)} />
      </MBottomSheet>}
    </>
  );
}

export function MAgendaScreen() {
  const L = useVocab();
  const navigate = useNavigate();
  const onError = useAgendaErrorToast();
  const projects = useAgendaProjects();
  const focus = useFocusParam();
  const agenda = useAgendaController({ initialView: 'list', projectId: projects.current, focus, onError });
  const exportIcs = useAgendaExport();
  const [selectedDay, setSelectedDay] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [sheet, setSheet] = useState<Sheet>(null);
  const entries: MenuEntry[] = [
    { id: 'show-done', label: L.agShowDone, checked: agenda.showDone, run: () => agenda.setShowDone(!agenda.showDone) },
    { id: 'import', label: L.agImportIcs, run: () => setSheet('import') },
    { id: 'export', label: L.agExportIcs, run: () => exportIcs(agenda.projectFilter || undefined) },
    { id: 'settings', label: L.agOpenSettings, run: () => setSheet('settings') },
  ];
  return (
    <MAgendaView agenda={agenda} selectedDay={selectedDay}
      onPickDay={(date) => setSelectedDay((current) => (current === date ? null : date))}
      onBack={() => mobileHeaderBack(navigate, '/m/project')} onMenu={() => setMenuOpen(true)}
      menu={menuOpen ? <AgendaMenu entries={entries} onClose={() => setMenuOpen(false)} /> : null}
      overlay={<Sheets agenda={agenda} sheet={sheet} setSheet={setSheet} projects={projects} onError={onError} />} />
  );
}
