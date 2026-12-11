import type { CSSProperties } from 'react';
import { Button, IconButton } from '@/design';
import { useVocab, type Vocab } from '@/i18n';
import type { AgendaScope, AgendaSettings } from './agenda-types';
import type { ChoiceOption } from './agenda-field-kit';
import { FieldVariantContext, type FieldVariant } from './agenda-field-kit';
import { AgendaEditorFields } from './AgendaEditorFields';
import { CloseGlyph } from './AgendaGlyphs';
import type { AgendaEditor, ScopePrompt } from './useAgendaEditor';

// The editor as a panel: the desktop modal docks it on the right, the mobile sheet fills with it.
// Saving or deleting one occurrence of a repeating item swaps the footer for the scope choice.

const SCOPE_KEY: Record<AgendaScope, keyof Vocab> = { this: 'agScopeThis', following: 'agScopeFollowing', all: 'agScopeAll' };

export function AgendaScopePrompt({ prompt, onPick, onCancel }: {
  prompt: ScopePrompt; onPick: (scope: AgendaScope) => void; onCancel: () => void;
}): JSX.Element {
  const L = useVocab();
  return (
    <div data-agenda-scope-prompt={prompt.action} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <div style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--proto-ink)' }}>{prompt.action === 'save' ? L.agScopeEdit : L.agScopeDelete}</div>
      {prompt.scopes.map((scope) => (
        <Button key={scope} data-agenda-scope={scope} variant={prompt.action === 'delete' ? 'danger-outline' : 'secondary'}
          onClick={() => onPick(scope)} style={{ justifyContent: 'flex-start' }}>{L[SCOPE_KEY[scope]]}</Button>
      ))}
      <Button variant="ghost" onClick={onCancel}>{L.cancel}</Button>
    </div>
  );
}

export interface AgendaEditorPanelProps {
  editor: AgendaEditor;
  projects: ChoiceOption<string>[];
  settings?: AgendaSettings;
  pending: boolean;
  variant: FieldVariant;
  onOpenSession: (sessionId: string) => void;
}

function Provenance({ editor, onOpenSession }: Pick<AgendaEditorPanelProps, 'editor' | 'onOpenSession'>) {
  const L = useVocab();
  const target = editor.state?.target;
  if (target?.mode !== 'edit') return null;
  const { createdBy, wake } = target.item;
  if (createdBy.type !== 'agent' && !wake) return null;
  const link = (sessionId: string, label: string) => (
    <button type="button" onClick={() => onOpenSession(sessionId)} style={{ border: 0, padding: 0, background: 'transparent', color: 'var(--proto-accent)', cursor: 'pointer', fontSize: 12 }}>{label}</button>
  );
  return (
    <div data-agenda-provenance style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12, color: 'var(--proto-muted)' }}>
      {createdBy.type === 'agent' && <span>{L.agCreatedByAgent} · {link(createdBy.sessionId, L.agOpenSession)}</span>}
      {wake && <span data-agenda-wake style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
        {L.agWakes} · {link(wake.sessionId, wake.sessionTitle || L.agOpenSession)}
        <button type="button" onClick={() => void editor.removeWake()} style={{ border: 0, padding: 0, background: 'transparent', color: 'var(--proto-danger)', cursor: 'pointer', fontSize: 12 }}>{L.agRemoveWake}</button>
      </span>}
    </div>
  );
}

/** Flips a saved deadline (the opened occurrence of a repeating one) at once; no scope question. */
function DoneButton({ editor, pending, style }: Pick<AgendaEditorPanelProps, 'editor' | 'pending'> & { style?: CSSProperties }) {
  const L = useVocab();
  const subject = editor.doneSubject;
  if (!subject) return null;
  const done = subject.status === 'done';
  return (
    <Button variant="secondary" data-agenda-done={done ? 'done' : 'open'} aria-pressed={done} disabled={pending}
      onClick={() => void editor.toggleDone()} style={style}>{done ? L.agMarkOpen : L.agMarkDone}</Button>
  );
}

function Footer({ editor, pending }: Pick<AgendaEditorPanelProps, 'editor' | 'pending'>) {
  const L = useVocab();
  const state = editor.state!;
  if (state.prompt) {
    const { action } = state.prompt;
    return <AgendaScopePrompt prompt={state.prompt} onCancel={editor.dismissPrompt}
      onPick={(scope) => void (action === 'save' ? editor.save(scope) : editor.remove(scope))} />;
  }
  const editing = state.target.mode === 'edit';
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
      {editing && <Button variant="danger-outline" data-agenda-delete disabled={pending} onClick={() => void editor.remove()}>{L.agDelete}</Button>}
      <DoneButton editor={editor} pending={pending} />
      <Button variant="secondary" onClick={editor.close} style={{ marginLeft: 'auto' }}>{L.cancel}</Button>
      <Button variant="primary" data-agenda-save disabled={pending} onClick={() => void editor.save()}>{editing ? L.agSave : L.agCreate}</Button>
    </div>
  );
}

function DesktopLayout(props: AgendaEditorPanelProps & { title: string }) {
  const L = useVocab();
  const { editor } = props;
  const state = editor.state!;
  return (
    <div data-agenda-editor={state.target.mode} style={{ display: 'flex', flexDirection: 'column', minHeight: 0, height: '100%' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '12px 10px 8px 16px', flex: 'none' }}>
        <span style={{ fontSize: 14, fontWeight: 620, color: 'var(--proto-ink)' }}>{props.title}</span>
        <IconButton label={L.cmClose} size={26} onClick={editor.close} style={{ marginLeft: 'auto' }}><CloseGlyph size={12} /></IconButton>
      </div>
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '4px 16px 16px', display: 'flex', flexDirection: 'column', gap: 14 }}>
        <Provenance editor={editor} onOpenSession={props.onOpenSession} />
        <AgendaEditorFields form={state.form} errors={editor.errors} showRequired={state.showRequired} projects={props.projects}
          settings={props.settings} onChange={editor.change} />
      </div>
      <div style={{ flex: 'none', padding: '10px 16px 14px', borderTop: '1px solid var(--proto-line-2)' }}>
        <Footer editor={editor} pending={props.pending} />
      </div>
    </div>
  );
}

// The phone sheet scrolls as a whole, so the actions sit in its title row (Cancel · title · Save)
// rather than in a footer under a long form; Delete closes the form.
function MobileLayout(props: AgendaEditorPanelProps & { title: string }) {
  const L = useVocab();
  const { editor, pending } = props;
  const state = editor.state!;
  const editing = state.target.mode === 'edit';
  const prompt = state.prompt;
  return (
    <div data-agenda-editor={state.target.mode} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <Button variant="ghost" onClick={editor.close}>{L.cancel}</Button>
        <span style={{ flex: 1, textAlign: 'center', fontSize: 15, fontWeight: 620, color: 'var(--proto-ink)' }}>{props.title}</span>
        <Button variant="primary" data-agenda-save disabled={pending} onClick={() => void editor.save()}>{editing ? L.agSave : L.agCreate}</Button>
      </div>
      {prompt && <AgendaScopePrompt prompt={prompt} onCancel={editor.dismissPrompt}
        onPick={(scope) => void (prompt.action === 'save' ? editor.save(scope) : editor.remove(scope))} />}
      <Provenance editor={editor} onOpenSession={props.onOpenSession} />
      <AgendaEditorFields form={state.form} errors={editor.errors} showRequired={state.showRequired} projects={props.projects}
        settings={props.settings} onChange={editor.change} />
      {editing && !prompt && <div style={{ display: 'flex', gap: 8 }}>
        <DoneButton editor={editor} pending={pending} style={{ flex: 1 }} />
        <Button variant="danger-outline" data-agenda-delete disabled={pending} onClick={() => void editor.remove()} style={{ flex: 1 }}>{L.agDelete}</Button>
      </div>}
    </div>
  );
}

export function AgendaEditorPanel(props: AgendaEditorPanelProps): JSX.Element | null {
  const L = useVocab();
  const state = props.editor.state;
  if (!state) return null;
  const title = state.target.mode === 'edit' ? L.agEditItem : L.agNewItem;
  return (
    <FieldVariantContext.Provider value={props.variant}>
      {props.variant === 'desktop' ? <DesktopLayout {...props} title={title} /> : <MobileLayout {...props} title={title} />}
    </FieldVariantContext.Provider>
  );
}
