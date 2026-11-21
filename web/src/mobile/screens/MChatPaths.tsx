import { useState, type CSSProperties } from 'react';
import { useVocabOptional } from '@/i18n';
import { MBottomSheet, MC, MONO } from '@/mobile/ui/kit';
import { allowedPathKey } from '@/features/session/composer/allowed-paths';
import { displayPath, type PathSuggestion, type PickedPath } from '@/features/session/composer/path-picker';
import { PathGlyph } from '@/features/session/composer/PathGlyph';
import type { AllowedPathsControl } from '@/features/session/composer/useAllowedPaths';
import { usePathBrowser, type PathBrowser } from '@/features/session/composer/usePathBrowser';
import type { PathCompletion } from '@/features/session/composer/usePathCompletion';

// The phone's server paths: the `@` completion above the composer (tap a folder to open it, the
// trailing + to insert), the ＋ menu's browse sheet, and a clean conversation's allowed folders.

export type MPathMode = 'insert' | 'add';

const ROW: CSSProperties = {
  display: 'flex', alignItems: 'center', gap: 10, minHeight: 44, padding: '0 4px 0 12px',
  borderBottom: `1px solid ${MC.divider}`, cursor: 'pointer',
};
const LABEL: CSSProperties = {
  minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', font: `500 13px ${MONO}`, color: MC.ink,
};
const PILL: CSSProperties = {
  flex: 'none', height: 30, padding: '0 12px', borderRadius: 'var(--r-pill)', border: 0, fontSize: 13,
  fontFamily: 'var(--font-ui)', cursor: 'pointer',
};
const ACTION: CSSProperties = {
  flex: 'none', fontSize: 13, fontWeight: 600, color: MC.sub, border: '1px solid var(--proto-line-3)',
  borderRadius: 'var(--r-chip)', padding: '5px 10px', background: 'var(--material-control-bg)', cursor: 'pointer',
};

function TakeKey({ label, onTake }: { label: string; onTake: () => void }): JSX.Element {
  return (
    <button type="button" aria-label={label} data-path-take="" onClick={(event) => { event.stopPropagation(); onTake(); }}
      style={{ flex: 'none', width: 40, height: 40, border: 0, background: 'transparent', color: MC.sub, fontSize: 20, lineHeight: 1, cursor: 'pointer' }}>
      +
    </button>
  );
}

/** The `@` menu, in the slash menu's slot: a folder or device opens on tap, + inserts. */
export function MobilePathMenu({ completion }: { completion: PathCompletion }): JSX.Element {
  const copy = useVocabOptional();
  const rows = completion.suggestions;
  const tap = (row: PathSuggestion): void => {
    if (row.kind === 'dir' || row.kind === 'device') completion.enter(row);
    else completion.pick(row);
  };
  const status = completion.error ? `${copy.ppListFailed} · ${completion.error}` : completion.loading ? copy.cmLoading : copy.ppNoMatches;
  return (
    <div data-mobile-path-menu="" style={{ margin: '0 0 7px', maxHeight: 264, overflowY: 'auto', border: `1px solid ${MC.hairline}`, borderRadius: 'var(--r-card)', background: 'var(--material-inset-bg)', boxShadow: 'var(--material-control-shadow)' }}>
      {rows.map((row) => (
        <div key={row.key} data-mobile-path-row={row.key} onClick={() => tap(row)} style={ROW}>
          <PathGlyph kind={row.kind} size={14} color={MC.muted} />
          <span style={{ ...LABEL, flex: '0 1 auto' }}>{row.label}</span>
          <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 12, color: MC.muted }}>
            {row.kind === 'folder' ? copy.ppThisFolder : row.host ? copy.ppServer : row.detail}
          </span>
          {row.kind === 'dir' && row.pick ? <TakeKey label={copy.ppInsert} onTake={() => completion.pick(row)} /> : null}
        </div>
      ))}
      {rows.length === 0 ? (
        <div data-mobile-path-status="" style={{ padding: '12px', fontSize: 13, color: completion.error ? MC.fail : MC.muted }}>{status}</div>
      ) : null}
    </div>
  );
}

function DevicePills({ browser }: { browser: PathBrowser }): JSX.Element {
  const copy = useVocabOptional();
  const choices: (string | undefined)[] = [undefined, ...browser.devices];
  return (
    <div role="radiogroup" aria-label={copy.ppDevice} style={{ display: 'flex', gap: 6, overflowX: 'auto', scrollbarWidth: 'none', padding: '0 2px 8px' }}>
      {choices.map((device) => {
        const on = device === browser.device;
        return (
          <button key={device ?? ''} type="button" role="radio" aria-checked={on} data-path-device-option={device ?? ''}
            onClick={() => browser.setDevice(device)}
            style={{ ...PILL, background: on ? 'var(--ink-solid-bg)' : 'var(--proto-gray)', color: on ? 'var(--ink-solid-fg)' : MC.sub }}>
            {device ?? copy.ppServer}
          </button>
        );
      })}
    </div>
  );
}

function BrowserList({ browser, mode, onTake }: {
  browser: PathBrowser;
  mode: MPathMode;
  onTake: (row: PathSuggestion) => void;
}): JSX.Element {
  const copy = useVocabOptional();
  const status = browser.error ? `${copy.ppListFailed} · ${browser.error}`
    : browser.loading ? copy.cmLoading : browser.rows.length === 0 ? copy.ppEmptyFolder : null;
  return (
    <div style={{ border: `1px solid ${MC.hairline}`, borderRadius: 'var(--r-card)', overflow: 'hidden' }}>
      {browser.listing?.parent ? (
        <div data-action="parent" onClick={browser.up} style={{ ...ROW, color: MC.muted, fontSize: 13 }}>
          <span aria-hidden="true" style={{ width: 14, textAlign: 'center' }}>↑</span>{copy.ppParent}
        </div>
      ) : null}
      {browser.rows.map((row) => (
        <div key={row.key} data-browser-row={row.label} onClick={() => (row.kind === 'dir' ? browser.open(row) : onTake(row))} style={ROW}>
          <PathGlyph kind={row.kind} size={14} color={MC.muted} />
          <span style={{ ...LABEL, flex: 1, fontWeight: 400 }}>{row.label}</span>
          <TakeKey label={mode === 'add' ? copy.ppAdd : copy.ppInsert} onTake={() => onTake(row)} />
        </div>
      ))}
      {status ? <div data-browser-status="" style={{ padding: 12, fontSize: 13, color: browser.error ? MC.fail : MC.muted }}>{status}</div> : null}
    </div>
  );
}

/** Device pills, the path field, the folder's rows, and "take the folder shown". */
export function MPathBrowserBody({ browser, mode, onPick }: {
  browser: PathBrowser;
  mode: MPathMode;
  onPick: (picked: PickedPath) => void;
}): JSX.Element {
  const copy = useVocabOptional();
  const take = (row?: PathSuggestion): void => { const picked = browser.pick(row); if (picked) onPick(picked); };
  return (
    <div data-mobile-path-browser={mode}>
      <DevicePills browser={browser} />
      <input data-path-input value={browser.input} placeholder={copy.ppPathPlaceholder} spellCheck={false} autoCapitalize="off" autoCorrect="off"
        onChange={(event) => browser.setInput(event.target.value)}
        style={{ width: '100%', boxSizing: 'border-box', height: 38, padding: '0 12px', marginBottom: 8, border: `1px solid ${MC.hairline}`, borderRadius: 'var(--r-control)', background: 'var(--material-inset-bg)', color: MC.ink, font: `400 16px ${MONO}`, outline: 'none' }} />
      <BrowserList browser={browser} mode={mode} onTake={take} />
      <button type="button" data-action="take-folder" disabled={!browser.listing} onClick={() => take()}
        style={{ ...ACTION, width: '100%', marginTop: 10, padding: '10px', opacity: browser.listing ? 1 : 0.5 }}>
        {mode === 'add' ? copy.ppAddFolder : copy.ppInsertFolder}
      </button>
    </div>
  );
}

function BrowserWithState({ mode, onPick }: { mode: MPathMode; onPick: (picked: PickedPath) => void }): JSX.Element {
  return <MPathBrowserBody browser={usePathBrowser()} mode={mode} onPick={onPick} />;
}

/** The ＋ menu's "server path" sheet: pick a path to insert into the message. */
export function PathBrowserSheet({ onPick, onClose }: { onPick: (picked: PickedPath) => void; onClose: () => void }): JSX.Element {
  const copy = useVocabOptional();
  return (
    <MBottomSheet onClose={onClose}>
      <div data-mobile-path-sheet="">
        <div style={{ fontSize: 17, fontWeight: 650, color: MC.ink, padding: '0 2px 10px' }}>{copy.ppServerPath}</div>
        <BrowserWithState mode="insert" onPick={onPick} />
      </div>
    </MBottomSheet>
  );
}

function AllowedRow({ control, index }: { control: AllowedPathsControl; index: number }): JSX.Element {
  const copy = useVocabOptional();
  const item = control.paths[index];
  const key = allowedPathKey(item);
  return (
    <div data-allowed-path={displayPath(item)} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 4px 8px 12px', borderBottom: `1px solid ${MC.divider}` }}>
      <span style={{ flex: 1, minWidth: 0, font: `500 12.5px ${MONO}`, color: MC.ink, wordBreak: 'break-all' }}>{displayPath(item)}</span>
      <button type="button" data-action="toggle-write" aria-pressed={item.write} onClick={() => control.setWrite(key, !item.write)}
        style={{ ...ACTION, fontWeight: 500, color: item.write ? MC.sub : MC.muted }}>
        {item.write ? copy.ppWritable : copy.ppReadOnly}
      </button>
      <button type="button" data-action="remove" aria-label={copy.ppRemove} onClick={() => control.remove(key)}
        style={{ flex: 'none', width: 36, height: 36, border: 0, background: 'transparent', color: MC.muted, fontSize: 18, cursor: 'pointer' }}>
        ×
      </button>
    </div>
  );
}

/** The allowed-folder list; "add" browses in place and only adds what is picked. */
export function MAllowedPathsSection({ control }: { control: AllowedPathsControl }): JSX.Element {
  const copy = useVocabOptional();
  const [adding, setAdding] = useState(false);
  if (adding) {
    return (
      <div data-allowed-browse="">
        <button type="button" data-action="back" onClick={() => setAdding(false)}
          style={{ border: 0, background: 'transparent', padding: '0 2px 8px', fontSize: 13, fontWeight: 600, color: MC.muted, cursor: 'pointer' }}>
          ‹ {copy.ppAllowed}
        </button>
        <BrowserWithState mode="add" onPick={(picked) => { control.add(picked); setAdding(false); }} />
      </div>
    );
  }
  return (
    <div data-allowed-paths="">
      <div style={{ fontSize: 13, fontWeight: 600, color: MC.muted, padding: '0 2px 5px' }}>{copy.ppAllowed}</div>
      <div style={{ border: `1px solid ${MC.hairline}`, borderRadius: 'var(--r-card)', overflow: 'hidden' }}>
        {control.paths.length === 0
          ? <div style={{ padding: 12, fontSize: 13, color: MC.muted }}>{copy.ppAllowedNone}</div>
          : control.paths.map((item, index) => <AllowedRow key={allowedPathKey(item)} control={control} index={index} />)}
      </div>
      {control.error ? <div role="alert" style={{ padding: '8px 2px 0', fontSize: 12.5, color: MC.fail }}>{copy.ppAllowedSaveFailed} · {control.error}</div> : null}
      <button type="button" data-action="add-path" onClick={() => setAdding(true)} style={{ ...ACTION, width: '100%', marginTop: 10, padding: '10px' }}>
        {copy.ppAdd}
      </button>
    </div>
  );
}

/** A clean draft's allowed folders, from the chip beside the clean switch. */
export function AllowedPathsSheet({ control, onClose }: { control: AllowedPathsControl; onClose: () => void }): JSX.Element {
  const copy = useVocabOptional();
  return (
    <MBottomSheet onClose={onClose}>
      <div data-mobile-allowed-sheet="">
        <div style={{ fontSize: 17, fontWeight: 650, color: MC.ink, padding: '0 2px 4px' }}>{copy.ppAllowed}</div>
        <div style={{ fontSize: 12.5, lineHeight: 1.55, color: MC.muted, padding: '0 2px 12px' }}>{copy.ppAllowedHint}</div>
        <MAllowedPathsSection control={control} />
      </div>
    </MBottomSheet>
  );
}
