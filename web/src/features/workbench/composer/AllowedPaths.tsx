import { useState, type CSSProperties } from 'react';
import { MENU_FOCUS, MONO } from '@/design/MenuChrome';
import { Popover } from '@/design/Popover';
import { useVocab } from '@/i18n';
import { allowedPathKey } from '@/features/session/composer/allowed-paths';
import { displayPath } from '@/features/session/composer/path-picker';
import type { AllowedPathsControl } from '@/features/session/composer/useAllowedPaths';
import { ProjectGlyph, quietChipStyle } from './composer-chip';
import { PathBrowserPanel } from './PathBrowserPanel';

// A clean conversation's allowed folders: the list (path, read & write / read only, remove) and
// "add", which opens the path browser in place and only adds what is picked. A draft shows it from
// a chip beside the clean toggle; a running clean session under its workspace.

const SMALL_BUTTON: CSSProperties = {
  flex: 'none', font: '500 12px var(--font-ui)', color: 'var(--proto-muted)', cursor: 'pointer',
  border: '1px solid var(--proto-line-3)', borderRadius: 'var(--r-chip)', padding: '3px 8px',
  background: 'var(--material-control-bg)', boxShadow: 'var(--material-control-shadow)',
};

const TITLE: CSSProperties = { fontSize: 12, fontWeight: 550, color: 'var(--proto-muted)' };

function AllowedRow({ control, index }: { control: AllowedPathsControl; index: number }): JSX.Element {
  const L = useVocab();
  const item = control.paths[index];
  const key = allowedPathKey(item);
  return (
    <div data-allowed-path={displayPath(item)} style={{ display: 'flex', alignItems: 'center', gap: 6, minHeight: 28 }}>
      <span style={{ flex: 1, minWidth: 0, font: `500 12px ${MONO}`, color: 'var(--proto-ink)', wordBreak: 'break-all' }}>{displayPath(item)}</span>
      <button type="button" className={MENU_FOCUS} data-action="toggle-write" aria-pressed={item.write}
        onClick={() => control.setWrite(key, !item.write)}
        style={{ ...SMALL_BUTTON, color: item.write ? 'var(--proto-ink-2)' : 'var(--proto-muted)' }}>
        {item.write ? L.ppWritable : L.ppReadOnly}
      </button>
      <button type="button" className={MENU_FOCUS} data-action="remove" aria-label={L.ppRemove} title={L.ppRemove}
        onClick={() => control.remove(key)}
        style={{ flex: 'none', width: 22, height: 22, border: 0, borderRadius: 'var(--r-chip)', background: 'transparent', color: 'var(--proto-muted)', fontSize: 14, lineHeight: 1, cursor: 'pointer' }}>
        ×
      </button>
    </div>
  );
}

function AllowedBrowse({ control, onDone }: { control: AllowedPathsControl; onDone: () => void }): JSX.Element {
  const L = useVocab();
  return (
    <div data-allowed-browse="" style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
      <button type="button" className={MENU_FOCUS} data-action="back" onClick={onDone}
        style={{ ...TITLE, alignSelf: 'flex-start', border: 0, background: 'transparent', padding: '0 2px', cursor: 'pointer' }}>
        ‹ {L.ppAllowed}
      </button>
      <PathBrowserPanel mode="add" onPick={(picked) => { control.add(picked); onDone(); }} />
    </div>
  );
}

/** The list and its "add"; browsing replaces the list until a pick or back. */
export function AllowedPathsSection({ control }: { control: AllowedPathsControl }): JSX.Element {
  const L = useVocab();
  const [adding, setAdding] = useState(false);
  if (adding) return <AllowedBrowse control={control} onDone={() => setAdding(false)} />;
  return (
    <div data-allowed-paths="" style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
      <div style={TITLE} title={L.ppAllowedHint}>{L.ppAllowed}</div>
      {control.paths.length === 0
        ? <div style={{ fontSize: 12.5, color: 'var(--proto-muted)', padding: '3px 0' }}>{L.ppAllowedNone}</div>
        : control.paths.map((item, index) => <AllowedRow key={allowedPathKey(item)} control={control} index={index} />)}
      {control.error ? (
        <div role="alert" data-allowed-error="" style={{ fontSize: 12, color: 'var(--proto-danger)' }}>{L.ppAllowedSaveFailed} · {control.error}</div>
      ) : null}
      <button type="button" className={MENU_FOCUS} data-action="add-path" onClick={() => setAdding(true)}
        style={{ ...SMALL_BUTTON, alignSelf: 'flex-end', color: 'var(--proto-ink-2)' }}>
        {L.ppAdd}
      </button>
    </div>
  );
}

/** A clean draft's chip beside the clean toggle: a folder and + while the list is empty, else its
 *  count. Opens the list. */
export function AllowedPathsChip({ control, disabled = false }: { control: AllowedPathsControl; disabled?: boolean }): JSX.Element {
  const L = useVocab();
  const [hover, setHover] = useState(false);
  const [open, setOpen] = useState(false);
  const count = control.paths.length;
  const chip = (
    <button type="button" data-chip="allowed-paths" className={MENU_FOCUS} disabled={disabled}
      title={L.ppAllowedHint} aria-label={`${L.ppAllowed} · ${count}`}
      onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}
      style={{ ...quietChipStyle((hover || open) && !disabled), flex: 'none', gap: 5, padding: '0 9px', opacity: disabled ? 0.55 : 1 }}>
      <ProjectGlyph />
      <span style={{ fontVariantNumeric: 'tabular-nums' }}>{count === 0 ? '+' : count}</span>
    </button>
  );
  if (disabled) return chip;
  return (
    <Popover trigger={chip} side="top" align="end" open={open} onOpenChange={setOpen}>
      <div style={{ width: 420, maxWidth: '80vw', padding: 4 }}>
        <AllowedPathsSection control={control} />
      </div>
    </Popover>
  );
}
