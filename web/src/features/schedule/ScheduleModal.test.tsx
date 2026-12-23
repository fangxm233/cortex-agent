import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LangProvider } from '@/i18n';
import { defaultScheduleForm, editableScheduleFields, scheduleModelOptions, type ScheduleForm } from './schedule-modal-vm';
import { modelKey } from '@/lib/model-selection';

vi.mock('@/design', async () => ({
  ...(await vi.importActual<typeof import('@/design')>('@/design')),
  Select: ({ options, value, ...props }: any) => (
    <div data-select-control data-select-value={String(value)} data-option-count={options.length} {...props} />
  ),
}));

const modal = vi.hoisted(() => ({ props: null as any, confirm: vi.fn() }));
vi.mock('@/design/Modal', async () => ({
  ...(await vi.importActual<typeof import('@/design/Modal')>('@/design/Modal')),
  Modal: (props: any) => {
    modal.props = props;
    return <div role="dialog" aria-label={props.title} style={props.contentStyle} {...props.contentDataAttributes}>{props.children}</div>;
  },
}));
vi.mock('@/design/dialog-store', async () => ({
  ...(await vi.importActual<typeof import('@/design/dialog-store')>('@/design/dialog-store')),
  confirmDialog: modal.confirm,
}));

import { ScheduleModal } from './ScheduleModal';

const selection = { backend: 'pi' as const, provider: 'deepseek', model: 'flash', thinking: 'xhigh', connection: null };


function mount(
  form: ScheduleForm,
  onChange = vi.fn(),
  mode: 'create' | 'edit' = 'create',
  onCancel = vi.fn(),
): ReactTestRenderer {
  let renderer!: ReactTestRenderer;
  act(() => {
    renderer = create(
      <LangProvider>
        <ScheduleModal
          form={form}
          mode={mode}
          editableFields={editableScheduleFields(mode, form.type)}
          onChange={onChange}
          onCancel={onCancel}
          onCreate={() => {}}
          valid
          pending={false}
          modelOptions={scheduleModelOptions(undefined, undefined, selection)}
          thinkingOptions={['', 'high', 'xhigh']}
          now={new Date('2030-01-01T00:00:00.000Z')}
        />
      </LangProvider>,
    );
  });
  return renderer;
}

function pick(renderer: ReactTestRenderer, field: string, value: string | number): void {
  act(() => {
    renderer.root.findByProps({ 'data-schedule-select': field }).props.onValueChange(value);
  });
}

beforeEach(() => {
  modal.props = null;
  modal.confirm.mockReset();
});

describe('ScheduleModal custom selections', () => {
  it('keeps read-only edit controls readable and keyboard semantics explicit', () => {
    const renderer = mount(defaultScheduleForm(null), vi.fn(), 'edit');
    const type = renderer.root.findByProps({ 'data-sched-type-opt': 'daily' });
    expect(type.type).toBe('button');
    expect(type.props.disabled).toBe(true);
    expect(type.props.style.opacity).toBeUndefined();
    expect(type.props.className).toContain('focus-visible:outline');
    expect(renderer.root.findAllByProps({ 'data-schedule-select': 'target' })).toHaveLength(0);
    expect(renderer.root.findByProps({ role: 'dialog' }).props.style).toMatchObject({
      width: 560, maxWidth: 'calc(100vw - 40px)', backdropFilter: 'var(--glass-filter)',
      background: 'var(--material-overlay-bg)', boxShadow: 'var(--material-overlay-shadow)',
    });
    expect(renderer.root.findAll(node => node.props.style?.background === 'var(--proto-card)')).toHaveLength(0);
  });

  it('emits full selection patches for model and thinking fields', () => {
    const onChange = vi.fn();
    const form = { ...defaultScheduleForm('nimbus'), type: 'interval' as const, selection };
    const renderer = mount(form, onChange);
    pick(renderer, 'intervalUnit', 'hr');
    pick(renderer, 'model', modelKey(selection));
    pick(renderer, 'thinking', 'high');
    pick(renderer, 'thinking', '');

    expect(onChange.mock.calls.map(([patch]) => patch)).toEqual([
      { intervalUnit: 'hr' },
      { selection },
      { selection: { ...selection, thinking: 'high' } },
      { selection: { ...selection, thinking: null } },
    ]);
  });

  it('draws the v2 dialog: quiet close, lifted type option, UI-face next run, ink primary', () => {
    const renderer = mount({ ...defaultScheduleForm(null), time: '09:00' });
    // No keycap chip: the close is a labelled icon button and Escape still closes.
    expect(renderer.root.findAll((node) => node.type === 'button' && node.children.includes('esc'))).toHaveLength(0);
    expect(renderer.root.findByProps({ 'aria-label': 'Close' }).props.className).toContain('text-proto-muted');

    const daily = renderer.root.findByProps({ 'data-sched-type-opt': 'daily' });
    expect(daily.props.style).toMatchObject({ background: 'var(--segment-active-bg)', color: 'var(--proto-ink)' });
    expect(JSON.stringify(daily.props.style)).not.toContain('accent');

    const nextRun = renderer.root.findByProps({ 'data-schedule-next-run': true });
    expect(nextRun.props.style.font).toBeUndefined();
    expect(nextRun.children.join('')).toMatch(/^Next run: (Today|Tomorrow) 09:00 · in /);

    const [save] = renderer.root.findAllByProps({ 'data-action': 'create-schedule' });
    expect(save.props.variant).toBe('primary');
    const json = JSON.stringify(renderer.toJSON());
    expect(json).not.toContain('IBM Plex Mono');
    expect(json).not.toContain('uppercase');
  });

  it('keeps delay units as strings and weekday values as numbers', () => {
    const onChange = vi.fn();
    const once = mount({ ...defaultScheduleForm(null), type: 'once' }, onChange);
    pick(once, 'delayUnit', 'min');

    const weekly = mount({ ...defaultScheduleForm(null), type: 'weekly' }, onChange);
    pick(weekly, 'dayOfWeek', 5);

    expect(onChange.mock.calls.map(([patch]) => patch)).toEqual([
      { delayUnit: 'min' },
      { dayOfWeek: 5 },
    ]);
  });

  it('closes on Escape with nothing changed, but never on an input method\'s Escape', () => {
    const onCancel = vi.fn();
    mount(defaultScheduleForm(null), vi.fn(), 'create', onCancel);
    const composing = { key: 'Escape', isComposing: true, preventDefault: vi.fn() };
    modal.props.onEscapeKeyDown(composing);
    expect(composing.preventDefault).toHaveBeenCalled();
    const plain = { key: 'Escape', preventDefault: vi.fn() };
    modal.props.onEscapeKeyDown(plain);
    expect(plain.preventDefault).not.toHaveBeenCalled();
    act(() => modal.props.onOpenChange(false));
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it('asks before Escape discards edits, and a click outside keeps them', async () => {
    const onCancel = vi.fn();
    const form = defaultScheduleForm(null);
    const renderer = mount(form, vi.fn(), 'create', onCancel);
    const edited = { ...form, message: 'check the build' };
    act(() => renderer.update(
      <LangProvider>
        <ScheduleModal form={edited} mode="create" editableFields={editableScheduleFields('create', form.type)}
          onChange={vi.fn()} onCancel={onCancel} onCreate={() => {}} valid pending={false}
          modelOptions={scheduleModelOptions(undefined, undefined, selection)} thinkingOptions={['']}
          now={new Date('2030-01-01T00:00:00.000Z')} />
      </LangProvider>,
    ));
    const outside = { preventDefault: vi.fn() };
    modal.props.onPointerDownOutside(outside);
    expect(outside.preventDefault).toHaveBeenCalled();

    modal.confirm.mockResolvedValueOnce(false);
    const keep = { key: 'Escape', preventDefault: vi.fn() };
    await act(async () => { modal.props.onEscapeKeyDown(keep); });
    expect(keep.preventDefault).toHaveBeenCalled();
    expect(modal.confirm).toHaveBeenCalledOnce();
    expect(onCancel).not.toHaveBeenCalled();

    modal.confirm.mockResolvedValueOnce(true);
    await act(async () => { modal.props.onEscapeKeyDown({ key: 'Escape', preventDefault: vi.fn() }); });
    expect(onCancel).toHaveBeenCalledOnce();
  });
});
