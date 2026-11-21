// Directory listings on a connected device, through its client's `list` action (path picker).

import { t } from '@core/i18n.js';
import { pathError } from '@core/dir-list.js';
import { getOnlineDevices, sendCommand } from './client-manager.js';
import type { ClientCapability, ListParams, ListResult } from './client-protocol.js';

/** Capability advertised in the device's `hello`; absent on clients older than the path picker. */
const FS_LIST_CAPABILITY: ClientCapability = 'fs-list';
const LIST_TIMEOUT_MS = 15_000;

export interface DeviceListDeps {
  getOnlineDevices: () => Array<{ device: string; platform: string; capabilities: string[] }>;
  sendCommand: (device: string, command: { action: 'list'; params: ListParams; timeout?: number }) => Promise<unknown>;
}

const LIVE_DEPS: DeviceListDeps = {
  getOnlineDevices,
  sendCommand: (device, command) => sendCommand(device, { ...command, params: { ...command.params } }),
};

/** The client's own failure texts, mapped to the localized ones the UI shows. */
const CLIENT_ERRORS: Array<[prefix: string, code: 'not-found' | 'not-available' | 'invalid-args', key: string]> = [
  ['Directory not found: ', 'not-found', 'ui.fs.notFound'],
  ['Not a directory: ', 'not-found', 'ui.fs.notDirectory'],
  ['Permission denied: ', 'not-available', 'ui.fs.denied'],
  ['Path must be absolute or start with ~: ', 'invalid-args', 'ui.fs.notAbsolute'],
];

function clientError(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  for (const [prefix, code, key] of CLIENT_ERRORS) {
    if (message.startsWith(prefix)) return pathError(code, t(key, { path: message.slice(prefix.length) }));
  }
  return pathError('not-available', message);
}

/** The device's platform as its client reported it, or throws when it cannot list folders. */
export function listableDevicePlatform(device: string, deps: DeviceListDeps = LIVE_DEPS): string {
  const info = deps.getOnlineDevices().find(d => d.device === device);
  if (!info) throw pathError('not-available', t('ui.fs.deviceOffline', { name: device }));
  if (!info.capabilities?.includes(FS_LIST_CAPABILITY)) {
    throw pathError('not-available', t('ui.fs.clientTooOld', { name: device }));
  }
  return info.platform;
}

/** List one directory on `device`. Errors carry a ui-service `code` and a localized message. */
export async function listRemoteDirectory(
  device: string,
  params: ListParams,
  deps: DeviceListDeps = LIVE_DEPS,
): Promise<ListResult> {
  listableDevicePlatform(device, deps);
  try {
    return await deps.sendCommand(device, { action: 'list', params, timeout: LIST_TIMEOUT_MS }) as ListResult;
  } catch (error) {
    throw clientError(error);
  }
}
