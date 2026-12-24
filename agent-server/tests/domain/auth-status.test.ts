import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'vitest';
import { modelsRepo, MODELS_FILE } from '../../src/store/models-repo.js';
import type { ClaudeSubscriptionSource } from '../../src/core/claude-credentials.js';
import type { ConnectionView } from '../../src/domain/connections/index.js';
import {
  getAuthStatus,
  preferredAuthType,
  type AuthStatusSnapshot,
  type GetAuthStatusOptions,
} from '../../src/domain/auth/auth-status.js';
import { clearLoginRejected, markLoginRejected } from '../../src/domain/auth/login-health.js';
import { loadPiRuntime, PI_SDK_PACKAGE, type PiRuntimeLoadResult } from '../../src/domain/auth/pi-runtime.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW_MS = Date.parse('2030-01-01T00:00:00.000Z');

test('preferred auth type uses probed capabilities with OAuth first', () => {
  const snapshot = {
    accounts: [
      { backend: 'pi', provider: 'dual', capabilities: ['api_key', 'oauth'] },
      { backend: 'pi', provider: 'key-only', capabilities: ['api_key'] },
    ],
  } as AuthStatusSnapshot;

  assert.equal(preferredAuthType(snapshot, 'pi', 'dual'), 'oauth');
  assert.equal(preferredAuthType(snapshot, 'pi', 'key-only'), 'api_key');
  assert.equal(preferredAuthType(snapshot, 'pi', 'missing'), null);
});

interface PiFixture {
  root: string;
  authPath: string;
  entryPath: string;
}

const providers = [
  { id: 'fresh', name: 'Fresh OAuth', auth: { oauth: {} } },
  { id: 'soon', name: 'Soon OAuth', auth: { apiKey: {}, oauth: {} } },
  { id: 'expired', name: 'Expired OAuth', auth: { oauth: {} } },
  { id: 'logged-out', name: 'Logged Out', auth: { apiKey: {} } },
  { id: 'environment', name: 'Environment Key', auth: { apiKey: {} } },
  { id: 'fallback', name: 'Fallback Key', auth: { apiKey: {} } },
  { id: 'models-key', name: 'Models Key', auth: { apiKey: {} } },
  { id: 'models-command', name: 'Models Command', auth: { apiKey: {} } },
  { id: 'runtime-plus-stored', name: 'Runtime Override', auth: { apiKey: {}, oauth: {} } },
  { id: 'api-key-metadata-only', name: 'API Key Metadata Only', auth: { apiKey: {} } },
  { id: 'oauth-metadata-only', name: 'OAuth Metadata Only', auth: { oauth: {} } },
];

const RUNTIME_FIXTURE_SOURCE = `
import { readFileSync } from 'node:fs';
const providers = ${JSON.stringify(providers)}.map(provider => {
  if (provider.auth.apiKey && provider.id !== 'api-key-metadata-only') {
    provider.auth.apiKey.login = async () => ({});
  }
  if (provider.auth.oauth && provider.id !== 'oauth-metadata-only') {
    provider.auth.oauth.login = async () => ({});
  }
  return provider;
});
export class ModelRuntime {
  static async create(options) {
    return new ModelRuntime(options);
  }
  constructor(options) {
    this.createOptions = options;
  }
  getProviders() {
    return providers;
  }
  getRegisteredProviderIds() {
    throw new Error('getRegisteredProviderIds must not be used');
  }
  getProviderAuthStatus(providerId) {
    if (providerId === 'environment') return { configured: true, source: 'environment' };
    if (providerId === 'fallback') return { configured: true, source: 'fallback' };
    if (providerId === 'models-key') return { configured: true, source: 'models_json_key' };
    if (providerId === 'models-command') return { configured: true, source: 'models_json_command' };
    if (providerId === 'runtime-plus-stored') return { configured: true, source: 'runtime' };
    const credential = readStoredCredential(providerId, this.createOptions.authPath);
    return credential ? { configured: true, source: 'stored' } : { configured: false };
  }
}
export function readStoredCredential(providerId, authPath) {
  const data = JSON.parse(readFileSync(authPath, 'utf8'));
  return data[providerId];
}
`;

/** A stand-in PI SDK module on disk, injected through the loader's module seam. */
function createPiFixture(entry = 'index.js'): PiFixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-auth-pi-'));
  const packageRoot = path.join(root, 'package');
  fs.mkdirSync(packageRoot, { recursive: true });
  fs.writeFileSync(path.join(packageRoot, 'package.json'), JSON.stringify({ type: 'module' }));
  fs.writeFileSync(path.join(packageRoot, 'index.js'), `export const VERSION = '9.8.7';\n${RUNTIME_FIXTURE_SOURCE}`);
  return {
    root, authPath: path.join(root, 'auth.json'),
    entryPath: path.join(packageRoot, entry),
  };
}

function writeJson(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value));
}

async function loadFixture(fixture: PiFixture): Promise<PiRuntimeLoadResult> {
  return loadPiRuntime({
    importModule: () => import(/* @vite-ignore */ pathToFileURL(fixture.entryPath).href),
    authPath: fixture.authPath,
  });
}

function requireAvailable(result: PiRuntimeLoadResult): asserts result is Extract<PiRuntimeLoadResult, { available: true }> {
  assert.equal(result.available, true, result.error ?? 'PI runtime should be available');
}

/** The two Anthropic slots as the inventory reports them: the `api` connection and the
 *  subscription's source. */
function claudeInventory(apiKey: boolean, subscription: ClaudeSubscriptionSource | null) {
  return {
    findClaude: (id: string) => (apiKey && id === 'api' ? { id: 'api' } as ConnectionView : null),
    claudeSubscriptionSource: () => subscription,
  };
}

function baseStatusOptions(
  fixture: PiFixture,
  piRuntime: PiRuntimeLoadResult,
  claudeCredentialsPath: string,
) {
  return {
    now: () => new Date(NOW_MS),
    claudeConfigDir: path.dirname(claudeCredentialsPath),
    piAuthPath: fixture.authPath,
    loadPiRuntime: async () => piRuntime,
    inventory: claudeInventory(true, 'claude-store'),
    getDefaultClaudeConnection: () => 'api',
    getActiveBackend: () => 'pi' as const,
    listFavorites: () => [
      { model: 'fixture', backend: 'pi' as const, provider: 'fresh' },
      { model: 'fixture-soon', backend: 'pi' as const, provider: 'soon' },
      { model: 'fixture-claude', backend: 'claude' as const, provider: null },
    ],
    getDefaultSelection: () => ({ backend: 'pi' as const, provider: 'expired' }),
  };
}

function account(snapshot: AuthStatusSnapshot, provider: string) {
  const result = snapshot.accounts.find(item => item.provider === provider);
  assert.ok(result, `missing account ${provider}`);
  return result;
}

function assertFreshAccount(snapshot: AuthStatusSnapshot): void {
  // PI renews the access token itself, so its expiry is not the login's.
  assert.deepEqual(account(snapshot, 'fresh'), {
    backend: 'pi', provider: 'fresh', connection: null, isDefault: true, identity: null, label: 'Fresh OAuth', capabilities: ['oauth'],
    authType: 'oauth', state: 'logged-in', source: 'stored', expiresAt: null,
    refreshExpiresAt: null, inUse: true,
    credentials: [{
      authType: 'oauth', state: 'logged-in', source: 'stored', expiresAt: null,
      refreshExpiresAt: null, manageable: true,
    }],
  });
}

function assertOtherStates(snapshot: AuthStatusSnapshot): void {
  assert.equal(account(snapshot, 'soon').state, 'expiring');
  assert.equal(account(snapshot, 'soon').credentials[0]?.state, 'expiring');
  assert.equal(account(snapshot, 'soon').inUse, true);
  assert.equal(account(snapshot, 'expired').state, 'expired');
  assert.equal(account(snapshot, 'expired').credentials[0]?.state, 'expired');
  assert.equal(account(snapshot, 'expired').inUse, true);
  assert.equal(account(snapshot, 'logged-out').state, 'logged-out');
  assert.deepEqual(account(snapshot, 'logged-out').credentials, []);
}

function assertModelsJsonKey(snapshot: AuthStatusSnapshot): void {
  assert.deepEqual(account(snapshot, 'models-key'), {
    backend: 'pi', provider: 'models-key', connection: null, isDefault: true, identity: null, label: 'Models Key', capabilities: ['api_key'],
    authType: 'api_key', state: 'logged-in', source: 'models_json_key',
    expiresAt: null, refreshExpiresAt: null, inUse: false, detail: 'models_json_key',
    credentials: [{
      authType: 'api_key', state: 'logged-in', source: 'models_json_key',
      expiresAt: null, refreshExpiresAt: null, manageable: false, detail: 'models_json_key',
    }],
  });
}

function assertRuntimeOverride(snapshot: AuthStatusSnapshot): void {
  const override = account(snapshot, 'runtime-plus-stored');
  assert.equal(override.authType, 'api_key');
  assert.equal(override.source, 'runtime');
  assert.deepEqual(override.credentials.map(item => ({
    authType: item.authType, source: item.source, manageable: item.manageable,
  })), [
    { authType: 'api_key', source: 'runtime', manageable: false },
    { authType: 'api_key', source: 'stored', manageable: true },
  ]);
}

function credentialManageable(
  snapshot: AuthStatusSnapshot,
  provider: string,
  source: string,
): boolean {
  const credential = account(snapshot, provider).credentials.find(item => item.source === source);
  assert.ok(credential, `missing ${provider}/${source} credential`);
  return credential.manageable;
}

function assertManageability(snapshot: AuthStatusSnapshot): void {
  assert.equal(credentialManageable(snapshot, 'anthropic', 'credentials.json'), true, 'Claude OAuth');
  assert.equal(credentialManageable(snapshot, 'anthropic', 'env'), true, 'Claude API key');
  assert.equal(credentialManageable(snapshot, 'fresh', 'stored'), true, 'PI stored');
  assert.equal(credentialManageable(snapshot, 'runtime-plus-stored', 'runtime'), false, 'PI runtime');
  assert.equal(credentialManageable(snapshot, 'environment', 'environment'), false, 'PI environment');
  assert.equal(credentialManageable(snapshot, 'fallback', 'fallback'), false, 'PI fallback');
  assert.equal(credentialManageable(snapshot, 'models-key', 'models_json_key'), false, 'PI models key');
  assert.equal(
    credentialManageable(snapshot, 'models-command', 'models_json_command'),
    false,
    'PI models command',
  );
}

function writeStateCredentials(fixture: PiFixture, secrets: string[]): void {
  writeJson(fixture.authPath, {
    fresh: { type: 'oauth', access: secrets[3], refresh: secrets[4], expires: NOW_MS + 7 * DAY_MS },
    // Without a refresh token the login ends with its access token.
    soon: { type: 'oauth', access: secrets[4], refresh: '', expires: NOW_MS + 7 * DAY_MS - 1 },
    expired: { type: 'oauth', access: secrets[5], refresh: '', expires: NOW_MS - 1 },
    'runtime-plus-stored': { type: 'api_key', key: secrets[6] },
  });
}

test('loadPiRuntime initializes the bundled SDK runtime against the given auth path', async () => {
  const fixture = createPiFixture();
  writeJson(fixture.authPath, {});
  try {
    const result = await loadFixture(fixture);
    requireAvailable(result);
    assert.equal(result.version, '9.8.7');
    assert.equal(result.entry, PI_SDK_PACKAGE);
    assert.equal(result.error, null);
    assert.deepEqual((result.runtime as unknown as { createOptions: unknown }).createOptions, {
      authPath: fixture.authPath, modelsPath: path.join(fixture.root, 'models.json'), allowModelNetwork: false,
    });
    assert.deepEqual(result.runtime.getProviders().map(item => item.id), providers.map(item => item.id));
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('getAuthStatus normalizes all states and models_json_key without secret fragments', async () => {
  const fixture = createPiFixture();
  const claudePath = path.join(fixture.root, 'claude', '.credentials.json');
  const secrets = [
    '\uE100\uE101', '\uE102\uE103', '\uE104\uE105', '\uE110\uE111',
    '\uE112\uE113', '\uE114\uE115', '\uE116\uE117',
  ];
  writeJson(claudePath, {
    claudeAiOauth: { accessToken: secrets[0], refreshToken: secrets[1], expiresAt: NOW_MS + 10 * DAY_MS },
  });
  writeStateCredentials(fixture, secrets);
  try {
    const snapshot = await getAuthStatus(baseStatusOptions(fixture, await loadFixture(fixture), claudePath));
    assertFreshAccount(snapshot);
    assertOtherStates(snapshot);
    assertModelsJsonKey(snapshot);
    assertRuntimeOverride(snapshot);
    assertManageability(snapshot);
    assert.deepEqual(account(snapshot, 'api-key-metadata-only').capabilities, []);
    assert.deepEqual(account(snapshot, 'oauth-metadata-only').capabilities, []);
    const serialized = JSON.stringify(snapshot);
    assert.equal(secrets.flatMap(secret => [...secret]).some(part => serialized.includes(part)), false);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('getAuthStatus exposes both Claude credentials and mirrors the mode-selected slot', async () => {
  const fixture = createPiFixture();
  const claudePath = path.join(fixture.root, 'claude', '.credentials.json');
  writeJson(fixture.authPath, {});
  writeJson(claudePath, { claudeAiOauth: {
    accessToken: '\uE120\uE121', refreshToken: '\uE122\uE123',
    expiresAt: NOW_MS + 30 * DAY_MS, refreshTokenExpiresAt: NOW_MS + DAY_MS,
    rateLimitTier: 'fixture',
  } });
  try {
    const options = baseStatusOptions(fixture, await loadFixture(fixture), claudePath);
    const apiAccount = account(await getAuthStatus(options), 'anthropic');
    assert.equal(apiAccount.authType, 'api_key');
    assert.equal(apiAccount.state, 'logged-in');
    assert.deepEqual(apiAccount.credentials.map(item => item.authType), ['api_key', 'oauth']);
    assert.equal(apiAccount.credentials[1]?.state, 'expiring');
    const oauthAccount = account(await getAuthStatus({ ...options, getDefaultClaudeConnection: () => 'subscription' }), 'anthropic');
    assert.equal(oauthAccount.authType, 'oauth');
    assert.equal(oauthAccount.state, 'expiring');
    assert.equal(oauthAccount.expiresAt, new Date(NOW_MS + DAY_MS).toISOString());
    assert.equal(oauthAccount.refreshExpiresAt, null);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('Claude status reads expiry metadata from an explicitly named Claude config dir', async () => {
  const fixture = createPiFixture();
  const configDir = path.join(fixture.root, 'custom-claude');
  const expiry = NOW_MS + 30 * DAY_MS;
  writeJson(fixture.authPath, {});
  writeJson(path.join(configDir, '.credentials.json'), { claudeAiOauth: {
    accessToken: '\uE12A\uE12B', refreshToken: '\uE12C\uE12D',
    expiresAt: NOW_MS + DAY_MS, refreshTokenExpiresAt: expiry,
  } });
  try {
    const claude = account(await getAuthStatus({
      now: () => new Date(NOW_MS),
      claudeConfigDir: configDir,
      piAuthPath: fixture.authPath,
      loadPiRuntime: async () => await loadFixture(fixture),
      getDefaultClaudeConnection: () => 'subscription',
      getActiveBackend: () => 'claude',
      listFavorites: () => [],
    } as GetAuthStatusOptions), 'anthropic');
    assert.equal(claude.source, 'credentials.json');
    assert.equal(claude.expiresAt, new Date(expiry).toISOString());
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('Claude OAuth lifetime is the refresh token, not the auto-refreshed access token', async () => {
  const fixture = createPiFixture();
  const claudePath = path.join(fixture.root, 'claude', '.credentials.json');
  writeJson(fixture.authPath, {});
  const writeOAuth = (refreshTokenExpiresAt: number) => writeJson(claudePath, { claudeAiOauth: {
    accessToken: '', refreshToken: '',
    expiresAt: NOW_MS + DAY_MS, refreshTokenExpiresAt,
  } });
  try {
    const options = {
      ...baseStatusOptions(fixture, await loadFixture(fixture), claudePath),
      getDefaultClaudeConnection: () => 'subscription',
    };
    writeOAuth(NOW_MS + 30 * DAY_MS);
    const healthy = account(await getAuthStatus(options), 'anthropic');
    assert.equal(healthy.state, 'logged-in');
    assert.equal(healthy.expiresAt, new Date(NOW_MS + 30 * DAY_MS).toISOString());
    assert.equal(healthy.refreshExpiresAt, null);

    writeOAuth(NOW_MS - 1);
    assert.equal(account(await getAuthStatus(options), 'anthropic').state, 'expired');
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('a Claude login Anthropic refused to refresh reads as expired, not as signed out', async () => {
  const fixture = createPiFixture();
  const claudePath = path.join(fixture.root, 'claude', '.credentials.json');
  const accountsDir = path.join(fixture.root, 'accounts');
  // What Claude Code leaves behind: the login's record with both tokens blanked.
  const blanked = { claudeAiOauth: { accessToken: '', refreshToken: '', expiresAt: 0, scopes: ['user:inference'], subscriptionType: 'max' } };
  writeJson(fixture.authPath, {});
  writeJson(claudePath, blanked);
  writeJson(path.join(accountsDir, 'school', '.credentials.json'), blanked);
  try {
    const snapshot = await getAuthStatus({
      ...baseStatusOptions(fixture, await loadFixture(fixture), claudePath),
      inventory: {
        ...claudeInventory(false, null),
        accounts: () => [
          { id: 'school', backend: 'claude', type: 'account', label: 'School' },
          { id: 'work', backend: 'claude', type: 'account', label: 'Work' },
        ],
      },
      getDefaultClaudeConnection: () => 'subscription', claudeAccountsDir: accountsDir,
    } as GetAuthStatusOptions);
    const claude = snapshot.accounts.filter(item => item.backend === 'claude');
    assert.deepEqual(claude.map(item => [item.connection, item.state, item.source]), [
      [null, 'expired', 'credentials.json'], ['school', 'expired', 'credentials.json'], ['work', 'logged-out', null],
    ]);
    assert.equal(claude[0]?.credentials[0]?.manageable, true, 'it can still be logged out');
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('a PI login with a refresh token is expired only once its refresh was refused', async () => {
  const fixture = createPiFixture();
  writeJson(fixture.authPath, { expired: { type: 'oauth', access: 'a', refresh: 'r', expires: NOW_MS - DAY_MS } });
  const login = { backend: 'pi' as const, provider: 'expired' };
  const state = async () => account(await getAuthStatus(
    baseStatusOptions(fixture, await loadFixture(fixture), path.join(fixture.root, 'missing')),
  ), 'expired').state;
  try {
    assert.equal(await state(), 'logged-in');
    markLoginRejected(login);
    assert.equal(await state(), 'expired');
    clearLoginRejected(login);
    assert.equal(await state(), 'logged-in');
  } finally {
    clearLoginRejected(login);
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('a legacy static token shows as the subscription only when the inventory says it runs on it', async () => {
  const fixture = createPiFixture();
  writeJson(fixture.authPath, {});
  try {
    const options = {
      ...baseStatusOptions(fixture, await loadFixture(fixture), path.join(fixture.root, 'missing-claude.json')),
      getDefaultClaudeConnection: () => 'subscription',
    };
    const legacy = account(await getAuthStatus({
      ...options, inventory: claudeInventory(false, 'dotenv-oauth-token'),
    }), 'anthropic');
    assert.equal(legacy.authType, 'oauth');
    assert.equal(legacy.state, 'unknown');
    assert.equal(legacy.source, 'legacy-env');
    assert.deepEqual(legacy.credentials, [{
      authType: 'oauth', state: 'unknown', source: 'legacy-env',
      expiresAt: null, refreshExpiresAt: null, manageable: true,
      detail: 'legacy_runtime_token',
    }]);

    const keychain = account(await getAuthStatus({
      ...options, inventory: claudeInventory(false, 'claude-store'),
    }), 'anthropic');
    assert.equal(keychain.state, 'logged-in');
    assert.equal(keychain.authType, 'oauth');
    assert.equal(keychain.source, 'keychain');
    assert.equal(keychain.expiresAt, null);

    const signedOut = account(await getAuthStatus({
      ...options, inventory: claudeInventory(false, null),
    }), 'anthropic');
    assert.equal(signedOut.state, 'logged-out');
    assert.deepEqual(signedOut.credentials, []);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('getAuthStatus never falls back across Claude auth slots', async () => {
  const fixture = createPiFixture();
  const claudePath = path.join(fixture.root, 'claude', '.credentials.json');
  writeJson(fixture.authPath, {});
  writeJson(claudePath, { claudeAiOauth: {
    accessToken: '\uE124\uE125', refreshToken: '\uE126\uE127', expiresAt: NOW_MS + 30 * DAY_MS,
  } });
  try {
    const options = baseStatusOptions(fixture, await loadFixture(fixture), claudePath);
    const apiAccount = account(await getAuthStatus({
      ...options, inventory: claudeInventory(false, 'claude-store'),
    }), 'anthropic');
    assert.equal(apiAccount.authType, null);
    assert.equal(apiAccount.state, 'logged-out');
    assert.deepEqual(apiAccount.credentials.map(item => item.authType), ['oauth']);
    const planAccount = account(await getAuthStatus({
      ...options, inventory: claudeInventory(true, null), getDefaultClaudeConnection: () => 'subscription',
    }), 'anthropic');
    assert.equal(planAccount.authType, null);
    assert.deepEqual(planAccount.credentials.map(item => item.authType), ['api_key']);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('PI import and export failures degrade without suppressing Claude status', async () => {
  const wrongShape = await loadPiRuntime({ importModule: async () => ({ VERSION: '\uE130 secret' }) });
  assert.equal(wrongShape.available, false);
  assert.equal(wrongShape.error, 'pi runtime exports unavailable');
  assert.equal(JSON.stringify(wrongShape).includes('\uE130'), false);

  const fixture = createPiFixture('missing.js');
  writeJson(fixture.authPath, {});
  const claudePath = path.join(fixture.root, 'claude', '.credentials.json');
  try {
    const failedImport = await loadFixture(fixture);
    assert.equal(failedImport.available, false);
    assert.equal(failedImport.error, 'pi runtime import failed');
    const snapshot = await getAuthStatus(baseStatusOptions(fixture, failedImport, claudePath));
    assert.equal(snapshot.accounts.length, 1);
    assert.equal(account(snapshot, 'anthropic').state, 'logged-in');
    assert.equal(snapshot.piRuntime.available, false);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('fresh install auth status does not require a configured model', async () => {
  fs.rmSync(MODELS_FILE, { force: true });
  modelsRepo.invalidate();
  const fixture = createPiFixture();
  const options = baseStatusOptions(fixture, await loadFixture(fixture), path.join(fixture.root, 'missing'));
  try {
    const snapshot = await getAuthStatus({ ...options, getActiveBackend: undefined, getDefaultClaudeConnection: undefined,
      listFavorites: undefined, getDefaultSelection: undefined });
    assert.ok(snapshot.accounts.length > 0);
    assert.ok(snapshot.accounts.every(item => !item.inUse));
  } finally { fs.rmSync(fixture.root, { recursive: true, force: true }); }
});

test('default-less models file is unconfigured but does not hide credentials', async () => {
  const fixture = createPiFixture();
  const options = baseStatusOptions(fixture, await loadFixture(fixture), path.join(fixture.root, 'missing'));
  fs.writeFileSync(MODELS_FILE, JSON.stringify({ favorites: [] }));
  modelsRepo.invalidate();
  try {
    const snapshot = await getAuthStatus({ ...options, getActiveBackend: undefined, getDefaultClaudeConnection: undefined,
      listFavorites: undefined, getDefaultSelection: undefined });
    assert.ok(snapshot.accounts.length > 0);
    assert.ok(snapshot.accounts.every(item => !item.inUse));
  } finally {
    fs.rmSync(MODELS_FILE, { force: true });
    modelsRepo.invalidate();
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('auth status still rejects an existing corrupt models file', async () => {
  fs.writeFileSync(MODELS_FILE, '{ broken');
  modelsRepo.invalidate();
  try {
    await assert.rejects(() => getAuthStatus(), /JSON|Unexpected|property name/i);
  } finally {
    fs.rmSync(MODELS_FILE, { force: true });
    modelsRepo.invalidate();
  }
});
