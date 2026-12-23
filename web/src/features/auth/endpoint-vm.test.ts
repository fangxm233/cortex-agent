import { describe, expect, it } from 'vitest';
import {
  canSaveEndpoint, currentEndpointUrl, endpointError, endpointWrite, loginShowsEndpoint,
} from './endpoint-vm';

const DEFAULT = 'https://api.openai.com/v1';
const base = { provider: 'openai', defaultBaseUrl: DEFAULT, baseUrl: null, overrideKeyed: false, editable: true };

describe('endpoint-vm', () => {
  it('reads the override first, then PI\'s own URL', () => {
    expect(currentEndpointUrl(base)).toBe(DEFAULT);
    expect(currentEndpointUrl({ ...base, baseUrl: 'https://relay.example' })).toBe('https://relay.example');
  });

  it('writes nothing for the URL already in use, whatever the trailing slash', () => {
    expect(endpointWrite(`${DEFAULT}/ `, base)).toEqual({ kind: 'none' });
  });

  it('stores a new URL as typed, trimmed', () => {
    expect(endpointWrite('  https://relay.example/v1 ', base)).toEqual({ kind: 'set', baseUrl: 'https://relay.example/v1' });
  });

  it('drops the override for the default URL, unless the override has its own key', () => {
    const override = { ...base, baseUrl: 'https://relay.example' };
    expect(endpointWrite(DEFAULT, override)).toEqual({ kind: 'remove' });
    expect(endpointWrite(DEFAULT, { ...override, overrideKeyed: true })).toEqual({ kind: 'set', baseUrl: DEFAULT });
  });

  it('only saves http(s) URLs', () => {
    expect(endpointError('')).toBe('url-required');
    expect(endpointError('relay.example')).toBe('url-scheme');
    expect(endpointError('http://127.0.0.1:8000')).toBeUndefined();
    expect(canSaveEndpoint('ftp://x', base)).toBe(false);
    expect(canSaveEndpoint(DEFAULT, base)).toBe(true);
  });

  it('shows the login field only for a built-in provider with a URL to show', () => {
    expect(loginShowsEndpoint(base)).toBe(true);
    expect(loginShowsEndpoint({ ...base, defaultBaseUrl: null })).toBe(false);
    expect(loginShowsEndpoint({ ...base, defaultBaseUrl: null, baseUrl: 'https://relay.example' })).toBe(true);
    expect(loginShowsEndpoint({ ...base, editable: false })).toBe(false);
    expect(loginShowsEndpoint(null)).toBe(false);
  });
});
