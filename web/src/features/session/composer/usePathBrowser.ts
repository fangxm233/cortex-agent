import { useState } from 'react';
import type { FsListing } from '@cortex-agent/ui-contract';
import {
  browseQuery, joinPath, splitDevicePrefix, type PathSuggestion, type PickedPath,
} from './path-picker';
import { usePathPicker } from './usePathPicker';

const HOME = '~/';

export interface PathBrowser {
  /** The device browsed; undefined for the server host. */
  device: string | undefined;
  devices: string[];
  setDevice: (device: string | undefined) => void;
  /** The path field: the folder shown, then a typed filter for its entries. */
  input: string;
  setInput: (value: string) => void;
  rows: PathSuggestion[];
  listing: FsListing | null;
  loading: boolean;
  error: string | null;
  /** Show a folder row's contents. */
  open: (row: PathSuggestion) => void;
  up: () => void;
  /** Record and return a row's path, or the shown folder's when no row is given. */
  pick: (row?: PathSuggestion) => PickedPath | null;
}

/**
 * The browse-and-pick panel's state (the ＋ menu's "server path" and the allowed-folder "add"):
 * a device, a path field sharing the `@` completion's rules, and the folder it lists.
 */
export function usePathBrowser(): PathBrowser {
  const [device, setDeviceState] = useState<string | undefined>(undefined);
  const [input, setInputState] = useState(HOME);
  const picker = usePathPicker(browseQuery(device, input));
  const listing = picker.listing;
  const showFolder = (path: string): void => setInputState(joinPath(path, ''));
  const setInput = (value: string): void => {
    // A pasted `device:path` moves to that device.
    const prefixed = splitDevicePrefix(value);
    if (prefixed) setDeviceState(prefixed.device);
    setInputState(prefixed ? prefixed.rest || HOME : value);
  };
  const pick = (row?: PathSuggestion): PickedPath | null => {
    const picked = row ? row.pick : listing && { ...(device ? { device } : {}), path: listing.path, kind: 'dir' as const };
    if (picked) picker.touch(picked);
    return picked ?? null;
  };
  return {
    device, devices: picker.devices, input, setInput, listing,
    setDevice: (next) => { setDeviceState(next); setInputState(HOME); },
    rows: picker.suggestions.filter((row) => row.kind !== 'folder'),
    loading: picker.loading, error: picker.error,
    open: (row) => { if (row.kind === 'dir' && row.pick) showFolder(row.pick.path); },
    up: () => { if (listing?.parent) showFolder(listing.parent); },
    pick,
  };
}
