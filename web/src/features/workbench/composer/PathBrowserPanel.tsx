import { useState, type CSSProperties } from 'react';
import { MENU_BUTTON_STYLE, MENU_FOCUS, MENU_ROW_PAD_X, MENU_SURFACE, MONO } from '@/design/MenuChrome';
import { useVocab } from '@/i18n';
import { displayPath, type PathSuggestion, type PickedPath } from '@/features/session/composer/path-picker';
import { usePathBrowser, type PathBrowser } from '@/features/session/composer/usePathBrowser';
import { PathGlyph } from '@/features/session/composer/PathGlyph';
import { isImeKey } from '@/lib/ime';

// Browse folders on the server or an online device and pick one: the ＋ menu's "server path"
// (inserts into the message) and the allowed-folder list's "add" (only adds). Click a folder to
// open it, the trailing + to take a row, or take the folder shown.

export type PathBrowserMode = 'insert' | 'add';

const FIELD: CSSProperties = {
  height: 28, boxSizing: 'border-box', border: '1px solid var(--proto-line-3)', borderRadius: 'var(--r-chip)',
  background: 'var(--material-control-bg)', color: 'var(--proto-ink)', font: `400 12px ${MONO}`,
};

const SMALL_BUTTON: CSSProperties = {
  flex: 'none', font: '500 12px var(--font-ui)', color: 'var(--proto-ink-2)', cursor: 'pointer',
  border: '1px solid var(--proto-line-3)', borderRadius: 'var(--r-chip)', padding: '4px 8px',
  background: 'var(--material-control-bg)', boxShadow: 'var(--material-control-shadow)',
};

function DeviceSwitch({ browser }: { browser: PathBrowser }): JSX.Element {
  const L = useVocab();
  const [open, setOpen] = useState(false);
  const choices: (string | undefined)[] = [undefined, ...browser.devices];
  const name = (device: string | undefined): string => device ?? L.ppServer;
  return (
    <span style={{ position: 'relative', flex: 'none' }}>
      <button type="button" className={MENU_FOCUS} data-path-device={browser.device ?? ''} aria-expanded={open}
        title={L.ppDevice} onClick={() => setOpen(!open)}
        style={{ ...FIELD, font: '500 12px var(--font-ui)', padding: '0 8px', cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 5 }}>
        {name(browser.device)}<span aria-hidden="true" style={{ fontSize: 8, color: 'var(--proto-muted)' }}>▾</span>
      </button>
      {open ? (
        <div role="listbox" style={{ position: 'absolute', top: 31, left: 0, zIndex: 2, minWidth: 140, padding: 4, borderRadius: 'var(--r-card)', border: '1px solid var(--proto-line)', ...MENU_SURFACE }}>
          {choices.map((device) => (
            <button key={device ?? ''} type="button" role="option" aria-selected={device === browser.device} className={MENU_FOCUS}
              data-path-device-option={device ?? ''}
              onClick={() => { setOpen(false); browser.setDevice(device); }}
              style={{ ...MENU_BUTTON_STYLE, display: 'block', padding: '6px 8px', fontSize: 12.5, cursor: 'pointer', color: 'var(--proto-ink)', background: device === browser.device ? 'var(--proto-line-2)' : 'transparent' }}>
              {name(device)}
            </button>
          ))}
        </div>
      ) : null}
    </span>
  );
}

function BrowserRow({ row, mode, onOpen, onTake }: {
  row: PathSuggestion;
  mode: PathBrowserMode;
  onOpen: () => void;
  onTake: () => void;
}): JSX.Element {
  const L = useVocab();
  const folder = row.kind === 'dir';
  return (
    <div data-browser-row={row.label} style={{ display: 'flex', alignItems: 'center', borderRadius: 'var(--r-chip)' }}
      className="hover:bg-[var(--proto-line-2)]">
      <button type="button" className={MENU_FOCUS} onClick={folder ? onOpen : onTake}
        style={{ ...MENU_BUTTON_STYLE, flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', gap: 8, padding: `6px ${MENU_ROW_PAD_X}px`, background: 'transparent', cursor: 'pointer' }}>
        <PathGlyph kind={row.kind} />
        <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', font: `400 12px ${MONO}`, color: 'var(--proto-ink)' }}>{row.label}</span>
      </button>
      <button type="button" className={MENU_FOCUS} data-browser-take={row.label} aria-label={mode === 'add' ? L.ppAdd : L.ppInsert}
        title={mode === 'add' ? L.ppAdd : L.ppInsert} onClick={onTake}
        style={{ flex: 'none', width: 26, height: 24, marginRight: 4, border: 0, borderRadius: 'var(--r-chip)', background: 'transparent', color: 'var(--proto-muted)', fontSize: 15, lineHeight: 1, cursor: 'pointer' }}>
        +
      </button>
    </div>
  );
}

function BrowserStatus({ browser }: { browser: PathBrowser }): JSX.Element | null {
  const L = useVocab();
  const filtered = browser.input.slice(-1) !== '/' && browser.input.slice(-1) !== '\\';
  if (browser.error) return <div data-browser-status="error" style={{ padding: `8px ${MENU_ROW_PAD_X}px`, fontSize: 12.5, color: 'var(--proto-danger)' }}>{L.ppListFailed} · {browser.error}</div>;
  let text: string | null = null;
  if (browser.loading) text = L.cmLoading;
  else if (browser.rows.length === 0) text = filtered ? L.ppNoMatches : L.ppEmptyFolder;
  else if (browser.listing?.truncated) text = L.ppTruncated;
  return text ? <div data-browser-status="note" style={{ padding: `8px ${MENU_ROW_PAD_X}px`, fontSize: 12.5, color: 'var(--proto-muted)' }}>{text}</div> : null;
}

function BrowserFooter({ browser, mode, onPick }: {
  browser: PathBrowser;
  mode: PathBrowserMode;
  onPick: (picked: PickedPath) => void;
}): JSX.Element {
  const L = useVocab();
  const listing = browser.listing;
  const take = (): void => { const picked = browser.pick(); if (picked) onPick(picked); };
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: `8px ${MENU_ROW_PAD_X}px 4px`, borderTop: '1px solid var(--proto-line)' }}>
      <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', font: `400 11.5px ${MONO}`, color: 'var(--proto-muted)' }}>
        {listing ? displayPath({ ...(browser.device ? { device: browser.device } : {}), path: listing.path }) : ''}
      </span>
      <button type="button" className={MENU_FOCUS} data-action="take-folder" disabled={!listing} onClick={take}
        style={{ ...SMALL_BUTTON, opacity: listing ? 1 : 0.5, cursor: listing ? 'pointer' : 'default' }}>
        {mode === 'add' ? L.ppAddFolder : L.ppInsertFolder}
      </button>
    </div>
  );
}

function BrowserField({ browser, onEnter }: { browser: PathBrowser; onEnter: () => void }): JSX.Element {
  const L = useVocab();
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '2px 2px 6px' }}>
      <DeviceSwitch browser={browser} />
      <input data-path-input autoFocus value={browser.input} placeholder={L.ppPathPlaceholder} spellCheck={false}
        onChange={(event) => browser.setInput(event.target.value)}
        onKeyDown={(event) => { if (event.key === 'Enter' && !isImeKey(event)) { event.preventDefault(); onEnter(); } }}
        style={{ ...FIELD, flex: 1, minWidth: 0, padding: '0 8px', outline: 'none' }} />
    </div>
  );
}

export function PathBrowserView({ browser, mode, onPick }: {
  browser: PathBrowser;
  mode: PathBrowserMode;
  onPick: (picked: PickedPath) => void;
}): JSX.Element {
  const L = useVocab();
  const take = (row: PathSuggestion): void => { const picked = browser.pick(row); if (picked) onPick(picked); };
  const first = browser.rows[0];
  const enterFirst = (): void => { if (first) (first.kind === 'dir' ? browser.open(first) : take(first)); };
  return (
    <div data-path-browser={mode} onClick={(event) => event.stopPropagation()}
      style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
      <BrowserField browser={browser} onEnter={enterFirst} />
      <div style={{ maxHeight: 260, overflowY: 'auto' }}>
        {browser.listing?.parent ? (
          <button type="button" className={MENU_FOCUS} data-action="parent" onClick={browser.up}
            style={{ ...MENU_BUTTON_STYLE, display: 'flex', alignItems: 'center', gap: 8, padding: `6px ${MENU_ROW_PAD_X}px`, background: 'transparent', cursor: 'pointer', fontSize: 12.5, color: 'var(--proto-muted)' }}>
            <span aria-hidden="true" style={{ width: 13, textAlign: 'center' }}>↑</span>{L.ppParent}
          </button>
        ) : null}
        {browser.rows.map((row) => (
          <BrowserRow key={row.key} row={row} mode={mode} onOpen={() => browser.open(row)} onTake={() => take(row)} />
        ))}
        <BrowserStatus browser={browser} />
      </div>
      <BrowserFooter browser={browser} mode={mode} onPick={onPick} />
    </div>
  );
}

/** The browser with its own state; mount it only while it is shown. */
export function PathBrowserPanel({ mode, onPick }: {
  mode: PathBrowserMode;
  onPick: (picked: PickedPath) => void;
}): JSX.Element {
  return <PathBrowserView browser={usePathBrowser()} mode={mode} onPick={onPick} />;
}
