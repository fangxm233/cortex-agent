import { useState } from 'react';
import { act, create } from 'react-test-renderer';
import { expect, it, vi } from 'vitest';
import { useMobileMessageEdit, type MobileMessageEdit } from './m-chat-edit';

it('keeps a failed mobile edit and restores the original draft only after success', async () => {
  const submit = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({});
  let edit!: MobileMessageEdit;
  let text = '';
  let changeText!: (value: string) => void;
  function Probe() {
    const [value, setText] = useState('Unsent draft');
    text = value;
    changeText = setText;
    edit = useMobileMessageEdit({
      rows: [{ kind: 'user', text: 'Original', turnIndex: 0 }], running: false,
      text: value, setText, rewind: { submit, pending: false }, onStart: vi.fn(),
    });
    return null;
  }
  const tree = create(<Probe />);
  act(() => edit.hold(0, null));
  act(() => edit.msgMenu?.onEdit?.());
  act(() => changeText('Revised'));
  await act(async () => edit.submit(text));
  expect(edit.armed).toBe(true);
  expect(text).toBe('Revised');
  await act(async () => edit.submit(text));
  expect(edit.armed).toBe(false);
  expect(text).toBe('Unsent draft');
  expect(submit).toHaveBeenNthCalledWith(2, 0, 'Revised');
  act(() => tree.unmount());
});

function editProbe(keepDraft: (text: string) => void) {
  const state: { edit?: MobileMessageEdit; text: string; changeText?: (value: string) => void } = { text: '' };
  function Probe() {
    const [value, setText] = useState('My unsent draft');
    state.text = value;
    state.changeText = setText;
    state.edit = useMobileMessageEdit({
      rows: [{ kind: 'user', text: 'Original', turnIndex: 0 }, { kind: 'user', text: 'Second', turnIndex: 1 }],
      running: false, text: value, setText, rewind: { submit: vi.fn(), pending: false }, onStart: vi.fn(), keepDraft,
    });
    return null;
  }
  return { state, Probe };
}

it('puts the unsent draft back in storage when the chat goes away mid-edit', () => {
  const keepDraft = vi.fn();
  const { state, Probe } = editProbe(keepDraft);
  const tree = create(<Probe />);
  act(() => state.edit!.hold(0, null));
  act(() => state.edit!.msgMenu?.onEdit?.());
  act(() => state.changeText!('Original, revised'));
  expect(keepDraft).not.toHaveBeenCalled();
  act(() => tree.unmount());
  expect(keepDraft).toHaveBeenLastCalledWith('My unsent draft');
});

it('keeps the draft from before the first edit when switching to another message mid-edit', () => {
  const keepDraft = vi.fn();
  const { state, Probe } = editProbe(keepDraft);
  const tree = create(<Probe />);
  act(() => state.edit!.hold(0, null));
  act(() => state.edit!.msgMenu?.onEdit?.());
  act(() => state.edit!.hold(1, null));
  act(() => state.edit!.msgMenu?.onEdit?.());
  expect(state.text).toBe('Second');
  act(() => state.edit!.editing!.onCancel());
  expect(state.text).toBe('My unsent draft');
  act(() => tree.unmount());
});
