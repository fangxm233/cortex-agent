import { M_SAFE_BOTTOM } from '@/design/mobile-tokens';
import { isImeComposing } from '@/mobile/ime';
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import type { SlashSuggestion } from '@/features/session/composer/composer-slash';
import { PlusGlyph } from '@/design';
import { CleanGlyph } from '@/features/workbench/composer/composer-chip';
import { useVocabOptional } from '@/i18n';
import { MC, MComposer, MONO, type MComposerProps } from '@/mobile/ui/kit';
import { ComposerAttachmentStrip } from './MChatAttachments';
import { EditBar } from './MChatMessageActions';
import { MChatActivityStrip } from './MChatActivity';
import type { MChatViewProps, MCleanDraft } from './MChatView.types';
import type { MChatSelection, MChatSelectionView } from './m-chat-selection';
import type { ChatOverlay } from './useChatOverlay';
import { MobilePathMenu } from './MChatPaths';
import { MobileSessionRefChips, MobileSessionRefMenu } from './MChatSessionRefs';

function CameraIcon(): JSX.Element {
  return <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke={MC.ink} strokeWidth="1.5"><rect x="1.5" y="4" width="13" height="9.5" rx="2" /><circle cx="8" cy="8.7" r="2.6" /><path d="M5.5 4l1-1.7h3l1 1.7" /></svg>;
}

function LibraryIcon(): JSX.Element {
  return <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke={MC.ink} strokeWidth="1.5"><rect x="2" y="2" width="12" height="12" rx="2.5" /><circle cx="6" cy="6" r="1.3" /><path d="M2.5 11.5 6 8.5l2.5 2 3-3 2 2" /></svg>;
}

function FileIcon(): JSX.Element {
  return <svg width="15" height="15" viewBox="0 0 14 14" fill="none" stroke={MC.ink} strokeWidth="1.4"><path d="M3 1.5h5.5L11.5 4v8.5h-8.5z" /><path d="M8.5 1.5V4H11" /></svg>;
}

function CommandsIcon(): JSX.Element {
  return <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke={MC.ink} strokeWidth="1.6"><path d="M10.5 2.5 5.5 13.5" /></svg>;
}

function FolderIcon(): JSX.Element {
  return <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke={MC.ink} strokeWidth="1.4" strokeLinejoin="round"><path d="M2 12.5v-8A1.5 1.5 0 0 1 3.5 3h2.8l1.4 1.6h4.8A1.5 1.5 0 0 1 14 6.1v6.4a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 12.5z" /></svg>;
}

interface AttachMenuItemProps {
  label: string;
  icon: ReactNode;
  onTap?: () => void;
  onClose: () => void;
  last?: boolean;
  itemKey?: string;
}

function AttachMenuItem(props: AttachMenuItemProps): JSX.Element {
  const tap = props.onTap ? (): void => { props.onTap?.(); props.onClose(); } : undefined;
  return (
    <div data-plus-item={props.itemKey} onClick={tap} style={{ display: 'flex', alignItems: 'center', gap: 9, padding: '11px 14px', borderBottom: props.last ? undefined : '1px solid var(--proto-line-2)', cursor: props.onTap ? 'pointer' : 'default', opacity: props.onTap ? 1 : 0.6 }}>
      {props.icon}<span style={{ fontSize: 13, color: MC.ink, minWidth: 0, overflowWrap: 'anywhere' }}>{props.label}</span>
    </div>
  );
}

export function AttachMenu({ onClose, onCamera, onLibrary, onFile, onCommands, onServerPath }: {
  onClose: () => void;
  onCamera: () => void;
  onLibrary: () => void;
  onFile: () => void;
  onCommands: () => void;
  /** Browse the server's and the online devices' folders for a path to insert. */
  onServerPath?: () => void;
}): JSX.Element {
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => { if (event.key === 'Escape' && !isImeComposing(event)) onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  const copy = useVocabOptional();
  // Mounted beside (not inside) the blurred composer, outside the isolated
  // transcript; the small menu samples the route. Preserve composer clearance.
  return (
    <><div onClick={onClose} style={{ position: 'absolute', inset: 0, zIndex: 5 }} /><div style={{ position: 'absolute', left: 12, bottom: `calc(124px + ${M_SAFE_BOTTOM})`, width: 208, background: 'var(--material-overlay-bg)', backdropFilter: MC.glassFilter, WebkitBackdropFilter: MC.glassFilter, border: '1px solid var(--panel-translucent-border)', borderRadius: 'var(--r-card)', boxShadow: 'var(--material-overlay-shadow)', overflow: 'hidden', zIndex: 6 }}>
      <AttachMenuItem label={copy.chatAttachCamera} onTap={onCamera} onClose={onClose} icon={<CameraIcon />} />
      <AttachMenuItem label={copy.chatAttachLibrary} onTap={onLibrary} onClose={onClose} icon={<LibraryIcon />} />
      <AttachMenuItem label={copy.chatAttachFile} onTap={onFile} onClose={onClose} icon={<FileIcon />} />
      <AttachMenuItem label={copy.chatAttachCommands} onTap={onCommands} onClose={onClose} icon={<CommandsIcon />} itemKey="commands" last={!onServerPath} />
      {onServerPath ? <AttachMenuItem label={copy.ppServerPath} onTap={onServerPath} onClose={onClose} icon={<FolderIcon />} itemKey="server-path" last /> : null}
    </div></>
  );
}

function RejectHeader({ props }: { props: MChatViewProps }): JSX.Element | null {
  const fallbackCancel = useVocabOptional().chatCancelReject;
  if (!props.rejectBar) return null;
  const cancelLabel = props.rejectBar.cancelLabel ?? fallbackCancel;
  return (
    <>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, background: MC.amberCard, border: `1px solid ${MC.amberBorder}`, borderRadius: 'var(--r-control)', padding: '8px 8px 8px 12px', marginBottom: 7 }}>
        <span style={{ width: 6, height: 6, borderRadius: '50%', background: MC.amber, flex: 'none' }} /><span style={{ fontSize: 12, fontWeight: 600, color: 'var(--proto-amber-fg)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{props.rejectBar.title}</span>
        <div role="button" aria-label={cancelLabel} onClick={props.rejectBar.onCancel} style={{ marginLeft: 'auto', width: 26, height: 26, borderRadius: 'var(--r-chip)', background: 'var(--material-control-bg)', boxShadow: 'var(--material-control-shadow)', border: `1px solid ${MC.amberBorder}`, display: 'flex', alignItems: 'center', justifyContent: 'center', color: MC.amberText, fontSize: 11, flex: 'none', cursor: 'pointer' }}>✕</div>
      </div>
      {props.rejectBar.chips.length > 0 && <div style={{ display: 'flex', gap: 6, padding: '0 2px 8px', overflowX: 'auto' }}>{props.rejectBar.chips.map((chip) => <span key={chip} role="button" onClick={() => props.rejectBar!.onChipTap(chip)} style={{ flex: 'none', fontSize: 11, fontWeight: 600, color: MC.sub, border: '1px solid var(--proto-line-3)', background: 'var(--material-control-bg)', boxShadow: 'var(--material-control-shadow)', borderRadius: 'var(--r-pill)', padding: '5px 11px', cursor: 'pointer' }}>{chip}</span>)}</div>}
    </>
  );
}

export function ComposerAbove({ props, overlay }: { props: MChatViewProps; overlay: ChatOverlay }): JSX.Element {
  const refs = props.sessionRefs;
  let mode: ReactNode = (
    <>
      {refs ? <MobileSessionRefChips refs={refs.refs} onRemove={refs.onRemove} /> : null}
      <ComposerAttachmentStrip attachments={props.attachments} onRetry={props.onRetryAttachment} onRemove={props.onRemoveAttachment} />
    </>
  );
  if (props.editing) mode = <EditBar onCancel={props.editing.onCancel} />;
  else if (props.rejectBar) mode = <RejectHeader props={props} />;
  return (
    <>
      <MChatActivityStrip props={props} overlay={overlay} />
      {mode}
    </>
  );
}

/** The quiet fill both toolbar chips wear: an alpha ink tint, never an opaque fill (the chips sit on
 *  the composer's glass card, and an opaque patch would punch a hole through the blur behind it). */
const composerChipStyle: CSSProperties = {
  display: 'flex', alignItems: 'center', gap: 5, border: 0,
  background: 'var(--proto-gray)', borderRadius: 'var(--r-control)', height: 32, padding: '0 11px',
  boxSizing: 'border-box', minWidth: 0, overflow: 'hidden', cursor: 'pointer',
  fontFamily: 'var(--font-ui)', fontSize: 13.5, color: 'var(--proto-ink-3)',
};

const CHIP_LABEL: CSSProperties = { minWidth: 0, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' };

const TOOL_GAP = 6;

/** Whether the engine chip's full face fits the row. The room is the toolbar span's width less the
 *  chips before this one; `full` is an unconstrained hidden copy of the face. Fractional widths, not
 *  rounded ones: half a pixel short already ellipsizes the model name. */
export function fullFaceFits(chip: HTMLElement, full: HTMLElement): boolean {
  const row = chip.parentElement;
  if (!row) return true;
  let used = 0;
  for (let el = chip.previousElementSibling; el; el = el.previousElementSibling) {
    used += el.getBoundingClientRect().width + TOOL_GAP;
  }
  return full.getBoundingClientRect().width <= row.getBoundingClientRect().width - used;
}

/** Rechecked on every render (a clean flip resizes the chip before this one) and whenever the row or
 *  the face itself resizes (rotation, a longer model name, fonts arriving). */
function useFullFaceFits(chip: React.RefObject<HTMLElement>, full: React.RefObject<HTMLElement>): boolean {
  const [fits, setFits] = useState(true);
  useLayoutEffect(() => {
    if (chip.current && full.current) setFits(fullFaceFits(chip.current, full.current));
  });
  useEffect(() => {
    const button = chip.current;
    const face = full.current;
    const row = button?.parentElement;
    if (!button || !face || !row || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(() => setFits(fullFaceFits(button, face)));
    observer.observe(row);
    observer.observe(face);
    return () => observer.disconnect();
  }, [chip, full]);
  return fits;
}

function SelectionChipFace({ label, sub }: { label: string; sub?: string | null }): JSX.Element {
  return (
    <>
      <span style={CHIP_LABEL}>{label}</span>
      {sub ? <span data-chip-sub style={{ flex: 'none', whiteSpace: 'nowrap', color: MC.muted }}>· {sub}</span> : null}
    </>
  );
}

/** Model and thinking level share one chip: the model in the chip's ink, the level a step fainter
 *  after it. When the whole face does not fit the row, the level goes first and goes whole, and only
 *  then does the model name ellipsize, since the model is the fact worth keeping on screen. */
function SelectionChip({ label, sub, onClick }: { label: string; sub?: string | null; onClick: () => void }): JSX.Element {
  const chip = useRef<HTMLButtonElement>(null);
  const full = useRef<HTMLSpanElement>(null);
  const fits = useFullFaceFits(chip, full);
  return (
    <>
      <button ref={chip} type="button" data-chip="selection" aria-label={sub ? `${label} · ${sub}` : label} onClick={onClick}
        style={{ ...composerChipStyle, flex: '0 1 auto' }}>
        <SelectionChipFace label={label} sub={fits ? sub : null} />
      </button>
      <span ref={full} aria-hidden="true" style={{ ...composerChipStyle, position: 'absolute', top: 0, right: 0, width: 'max-content', visibility: 'hidden', pointerEvents: 'none' }}>
        <SelectionChipFace label={label} sub={sub} />
      </span>
    </>
  );
}

/** The environment chip, immediately left of the engine one: where the turn runs, before what runs
 *  it. It names the agent outright — the environment decides whether the session has the skills and
 *  rules for the job at all, which is worth a glance rather than a sheet visit. A step fainter while
 *  the conversation is only following the host's default, so a name it chose for itself reads
 *  differently from a name it merely fell back to. On a draft it also carries clean mode (its sheet
 *  holds the switch and the allowed folders): inverted, with the clean glyph, while clean is on. It
 *  keeps its width — environment names are short — and only a long one is capped, so the width a
 *  phone lacks comes out of the engine chip's thinking level first. */
function AgentChip({ axis, label, followingDefault, clean, onClick }: {
  /** What the chip IS, for the screen reader — the name alone would not say. */
  axis: string;
  label: string;
  followingDefault: boolean;
  clean: boolean;
  onClick: () => void;
}): JSX.Element {
  const cleanLabel = useVocabOptional().wbClean;
  const color = clean ? MC.inkSolidFg : followingDefault ? MC.muted : composerChipStyle.color;
  return (
    <button
      type="button"
      data-chip="agent"
      data-agent-following-default={followingDefault ? 'true' : 'false'}
      data-agent-clean={clean ? 'true' : undefined}
      aria-label={clean ? `${axis} · ${label} · ${cleanLabel}` : `${axis} · ${label}`}
      onClick={onClick}
      style={{ ...composerChipStyle, flex: 'none', maxWidth: '38%', color,
        background: clean ? MC.inkSolid : composerChipStyle.background }}
    >
      {clean ? <CleanGlyph /> : null}
      <span style={CHIP_LABEL}>{label}</span>
    </button>
  );
}

/** Clean mode keeps its width and uses an inverted fill when enabled. */
function CleanChip({ clean }: { clean: MCleanDraft }): JSX.Element {
  const vocab = useVocabOptional();
  return (
    <button type="button" data-chip="clean" aria-pressed={clean.on} aria-label={`${vocab.wbClean} · ${vocab.wbCleanHint}`}
      disabled={clean.disabled} onClick={clean.onToggle}
      style={{ ...composerChipStyle, flex: 'none',
        background: clean.on ? 'var(--ink-solid-bg)' : composerChipStyle.background,
        color: clean.on ? 'var(--ink-solid-fg)' : MC.muted,
        opacity: clean.disabled ? 0.55 : 1, cursor: clean.disabled ? 'default' : 'pointer' }}>
      <span style={CHIP_LABEL}>{vocab.wbClean}</span>
    </button>
  );
}

/** A clean draft's allowed folders, beside the clean switch: a folder and + while empty, else the
 *  count. Opens the list sheet. */
function AllowedPathsChip({ count, onOpen }: { count: number; onOpen: () => void }): JSX.Element {
  const vocab = useVocabOptional();
  return (
    <button type="button" data-chip="allowed-paths" aria-label={`${vocab.ppAllowed} · ${count}`} onClick={onOpen}
      style={{ ...composerChipStyle, flex: 'none', gap: 3, padding: '0 8px' }}>
      <FolderIcon />
      <span style={{ fontVariantNumeric: 'tabular-nums' }}>{count === 0 ? '+' : count}</span>
    </button>
  );
}

export function ComposerLeading({ onClick }: { onClick: () => void }): JSX.Element {
  const vocab = useVocabOptional();
  return (
    <button type="button" aria-label={vocab.cmAttach} onClick={onClick} style={{ flex: 'none', width: 34, height: 34, borderRadius: '50%', border: 0, background: 'var(--proto-gray)', display: 'flex', alignItems: 'center', justifyContent: 'center', boxSizing: 'border-box', color: MC.sub, lineHeight: 0, cursor: 'pointer', padding: 0 }}>
      <PlusGlyph size={15} strokeWidth={1.8} />
    </button>
  );
}

/** The chips at the right of the composer toolbar, ahead of context usage and the send keys. With an
 *  environment chip, clean mode and its folders live behind it; without one they keep chips of their
 *  own. */
export function ComposerTools({ selection, view, clean, allowed }: {
  selection: MChatSelection;
  view: MChatSelectionView;
  clean?: MCleanDraft | null;
  /** A clean draft's allowed folders; absent while clean is off. */
  allowed?: { count: number; onOpen: () => void } | null;
}): JSX.Element {
  const axis = useVocabOptional().wbAgent;
  const agentChip = view.agentChip;
  return (
    <>
      {!agentChip && clean ? <CleanChip clean={clean} /> : null}
      {!agentChip && allowed ? <AllowedPathsChip count={allowed.count} onOpen={allowed.onOpen} /> : null}
      {agentChip ? (
        <AgentChip
          axis={axis}
          label={agentChip.label}
          followingDefault={agentChip.followingDefault}
          clean={!!clean?.on}
          onClick={() => selection.setAgentOpen(true)}
        />
      ) : null}
      <SelectionChip label={view.chip.main} sub={view.chip.sub} onClick={() => selection.setOpen(true)} />
    </>
  );
}

/** The hidden file input behind the ＋ menu's camera / library / file rows. */
export function useFilePicker(onFiles: (files: FileList) => void): {
  input: JSX.Element;
  camera: () => void;
  library: () => void;
  file: () => void;
} {
  const ref = useRef<HTMLInputElement>(null);
  const pick = (accept: string, capture?: string): void => {
    const el = ref.current;
    if (!el) return;
    el.accept = accept;
    if (capture) el.setAttribute('capture', capture);
    else el.removeAttribute('capture');
    el.click();
  };
  const input = (
    <input ref={ref} type="file" multiple style={{ display: 'none' }} onChange={(e) => {
      if (e.target.files && e.target.files.length > 0) onFiles(e.target.files);
      e.target.value = '';
    }} />
  );
  return {
    input,
    camera: () => pick('image/*', 'environment'),
    library: () => pick('image/*,video/*'),
    file: () => pick('*/*'),
  };
}

export function MobileSlashMenu({ suggestions, onPick }: {
  suggestions: SlashSuggestion[];
  onPick: (suggestion: SlashSuggestion) => void;
}): JSX.Element {
  return (
    <div data-mobile-slash-menu style={{ margin: '0 0 7px', maxHeight: 264, overflowY: 'auto', border: `1px solid ${MC.hairline}`, borderRadius: 'var(--r-card)', background: 'var(--material-inset-bg)', boxShadow: 'var(--material-control-shadow)' }}>
      {suggestions.map((suggestion) => <div key={suggestion.command} data-mobile-slash-command={suggestion.command} onClick={() => { if (!suggestion.disabled) onPick(suggestion); }} style={{ display: 'flex', alignItems: 'center', gap: 10, minHeight: 44, padding: '0 12px', borderBottom: `1px solid ${MC.divider}`, opacity: suggestion.disabled ? 0.45 : 1, cursor: suggestion.disabled ? 'default' : 'pointer' }}><span style={{ flex: 'none', font: `600 12px ${MONO}`, color: MC.ink }}>{suggestion.command}</span><span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 12.5, color: MC.muted }}>{suggestion.description}</span></div>)}
    </div>
  );
}

/** The `@` path menu or the `#` conversation menu while one is open, else the slash palette;
 *  nothing while an edit or an answer has the composer. */
function commandMenuFor(props: MChatViewProps, takenOver: boolean): ReactNode {
  if (takenOver) return undefined;
  const completion = props.paths?.completion;
  if (completion?.open) return <MobilePathMenu completion={completion} />;
  const refs = props.sessionRefs?.completion;
  if (refs?.open) return <MobileSessionRefMenu completion={refs} />;
  if (props.slashSuggestions?.length && props.onSlashPick) {
    return <MobileSlashMenu suggestions={props.slashSuggestions} onPick={props.onSlashPick} />;
  }
  return undefined;
}

export function MChatComposer({ props, shellRef, overlay, selection }: {
  props: MChatViewProps;
  shellRef: MComposerProps['shellRef'];
  overlay: ChatOverlay;
  selection: MChatSelectionView;
}): JSX.Element {
  const L = useVocabOptional();
  const takenOver = !!(props.editing || props.rejectBar);
  const allowed = props.cleanDraft?.on && props.paths?.allowed
    ? { count: props.paths.allowed.paths.length, onOpen: () => overlay.open('allowed') }
    : null;
  const onChange = (value: string, caret?: number): void => {
    props.onComposerChange(value);
    props.paths?.completion.track(value, caret ?? value.length);
    props.sessionRefs?.completion.track(value, caret ?? value.length);
  };
  return (
    <MComposer
      shellRef={shellRef}
      placeholder={props.composerPlaceholder ?? (props.attachments.length > 0 ? L.chatAttachPlaceholder : L.chatComposerPh)}
      value={props.composerValue} onChange={onChange} onSend={props.onSend} sendEnabled={props.sendEnabled}
      running={props.status.running}
      hasDraft={!!props.composerValue.trim() || props.attachments.length > 0 || !!props.sessionRefs?.refs.length}
      onStop={props.onStop} stopEnabled={props.stopEnabled}
      leading={takenOver ? undefined : <ComposerLeading onClick={() => overlay.toggle('attach')} />}
      tools={takenOver ? null : <ComposerTools selection={props.selection} view={selection} clean={props.cleanDraft} allowed={allowed} />}
      above={<ComposerAbove props={props} overlay={overlay} />}
      commandMenu={commandMenuFor(props, takenOver)}
      onPlus={() => overlay.toggle('attach')}
      lineUnit={L.chatLineUnit}
      charUnit={L.chatCharUnit}
      tone={props.editing ? 'accent' : props.rejectBar ? 'amber' : 'default'}
    />
  );
}
