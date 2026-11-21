import { describe, expect, it } from 'vitest';
import {
  addAllowedPath, allowedPathKey, MAX_ALLOWED_PATHS, removeAllowedPath, setAllowedPathWrite,
} from './allowed-paths';

describe('allowed paths', () => {
  it('adds a picked path with write access, once per device and path', () => {
    const one = addAllowedPath([], { path: '/srv/orchard' });
    expect(one).toEqual([{ path: '/srv/orchard', write: true }]);
    const two = addAllowedPath(one, { device: 'gpu-box', path: '/srv/orchard' });
    expect(two).toEqual([{ path: '/srv/orchard', write: true }, { device: 'gpu-box', path: '/srv/orchard', write: true }]);
    expect(addAllowedPath(two, { path: '/srv/orchard' })).toBe(two);
  });

  it('switches one entry to read only and removes one entry', () => {
    const list = [{ path: '/a', write: true }, { device: 'gpu-box', path: '/a', write: true }];
    const key = allowedPathKey({ device: 'gpu-box', path: '/a' });
    expect(setAllowedPathWrite(list, key, false)).toEqual([{ path: '/a', write: true }, { device: 'gpu-box', path: '/a', write: false }]);
    expect(removeAllowedPath(list, key)).toEqual([{ path: '/a', write: true }]);
  });

  it('stops at the server cap', () => {
    const full = Array.from({ length: MAX_ALLOWED_PATHS }, (_, index) => ({ path: `/p${index}`, write: true }));
    expect(addAllowedPath(full, { path: '/more' })).toBe(full);
  });
});
