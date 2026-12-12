import { forwardRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { MENU_FOCUS } from './MenuChrome';
import { Popover, type PopoverProps } from './Popover';

// A small menu in a popover: a column of actions, each optionally checked (a toggle or the picked
// preset). Arrow keys walk the rows; picking one runs it and closes the menu unless it is a toggle.

export interface ActionMenuItem {
  key: string;
  label: ReactNode;
  onSelect: () => void;
  /** A toggle or a choice: drawn with a tick when true, and announced as checked. */
  checked?: boolean;
  /** Keeps the menu open after picking (a toggle in a menu of actions). */
  keepOpen?: boolean;
  tone?: 'danger';
  /** A thin line above this row. */
  separated?: boolean;
}

export interface ActionMenuProps extends Pick<PopoverProps, 'align' | 'side' | 'layer'> {
  trigger: ReactNode;
  items: ActionMenuItem[];
  label: string;
  width?: number;
  /** Rendered under the rows (a custom form, for instance). */
  footer?: ReactNode;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

const ROW = 'flex w-full cursor-pointer items-center gap-2 rounded-[6px] border-0 bg-transparent px-2 py-[6px] text-left text-[13px] hover:bg-proto-line-2 focus-visible:bg-proto-line-2';

function moveFocus(event: KeyboardEvent<HTMLDivElement>): void {
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
  const rows = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]')];
  if (!rows.length) return;
  event.preventDefault();
  const at = rows.indexOf(document.activeElement as HTMLButtonElement);
  const step = event.key === 'ArrowDown' ? 1 : -1;
  rows[(at + step + rows.length) % rows.length]?.focus();
}

const Row = forwardRef<HTMLButtonElement, { item: ActionMenuItem; onPick: () => void }>(function Row({ item, onPick }, ref) {
  const checkable = item.checked !== undefined;
  return (
    <button ref={ref} type="button" role={checkable ? 'menuitemcheckbox' : 'menuitem'} aria-checked={checkable ? item.checked : undefined}
      data-menu-item={item.key} className={`${ROW} ${MENU_FOCUS}`} onClick={onPick}
      style={{ color: item.tone === 'danger' ? 'var(--proto-danger)' : 'var(--proto-ink)' }}>
      <span style={{ flex: 1, minWidth: 0 }}>{item.label}</span>
      {checkable && <span aria-hidden="true" style={{ width: 12, fontSize: 12, fontWeight: 700, color: 'var(--proto-accent)' }}>{item.checked ? '✓' : ''}</span>}
    </button>
  );
});

export function ActionMenu({ trigger, items, label, width = 200, footer, open, onOpenChange, ...placement }: ActionMenuProps): JSX.Element {
  const [ownOpen, setOwnOpen] = useState(false);
  const isOpen = open ?? ownOpen;
  const setOpen = (next: boolean) => { setOwnOpen(next); onOpenChange?.(next); };
  return (
    <Popover trigger={trigger} open={isOpen} onOpenChange={setOpen} align={placement.align ?? 'end'} side={placement.side} layer={placement.layer}>
      <div role="menu" aria-label={label} onKeyDown={moveFocus} style={{ width, display: 'flex', flexDirection: 'column', gap: 1 }}>
        {items.map((item, i) => (
          <div key={item.key}>
            {item.separated && i > 0 && <div aria-hidden="true" style={{ height: 1, margin: '4px 2px', background: 'var(--proto-line)' }} />}
            <Row item={item} ref={i === 0 ? (el) => el?.focus({ preventScroll: true }) : undefined}
              onPick={() => { item.onSelect(); if (!item.keepOpen) setOpen(false); }} />
          </div>
        ))}
        {footer}
      </div>
    </Popover>
  );
}
