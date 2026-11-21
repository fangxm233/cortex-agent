import type { AllowedPath } from '@cortex-agent/ui-contract';

// A clean session's authorized paths as the composer edits them: a picked path joins with write
// access, the same path twice is one entry, and the server caps the list at MAX_ALLOWED_PATHS.

export const MAX_ALLOWED_PATHS = 50;

export function allowedPathKey(target: { device?: string; path: string }): string {
  return `${target.device ?? ''}\u0000${target.path}`;
}

export function addAllowedPath(list: AllowedPath[], target: { device?: string; path: string }): AllowedPath[] {
  const key = allowedPathKey(target);
  if (list.some((item) => allowedPathKey(item) === key) || list.length >= MAX_ALLOWED_PATHS) return list;
  return [...list, { ...(target.device ? { device: target.device } : {}), path: target.path, write: true }];
}

export function removeAllowedPath(list: AllowedPath[], key: string): AllowedPath[] {
  return list.filter((item) => allowedPathKey(item) !== key);
}

export function setAllowedPathWrite(list: AllowedPath[], key: string, write: boolean): AllowedPath[] {
  return list.map((item) => (allowedPathKey(item) === key ? { ...item, write } : item));
}
