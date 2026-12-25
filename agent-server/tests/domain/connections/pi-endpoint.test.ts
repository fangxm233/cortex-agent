import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'vitest';
import { upsertConnectionFrom } from '../../../src/domain/connections/editor.js';
import { piProviderEndpoint, readBuiltinBaseUrls } from '../../../src/domain/connections/pi-endpoint.js';
import type { PiRuntimeLoadResult } from '../../../src/domain/auth/pi-runtime.js';

const BUILTIN = new Map([['openai', 'https://api.openai.com/v1'], ['deepseek', 'https://api.deepseek.com']]);
const builtinBaseUrls = async () => BUILTIN;

function tmpFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-pi-endpoint-'));
  return path.join(dir, 'config', 'connections.json');
}

test('a provider with no override shows PI\'s own URL and is editable', async () => {
  const endpoint = await piProviderEndpoint('openai', { file: tmpFile(), builtinBaseUrls });
  assert.deepEqual(endpoint, {
    provider: 'openai', defaultBaseUrl: 'https://api.openai.com/v1', baseUrl: null, overrideKeyed: false, editable: true,
  });
});

test('a stored override is the URL in use, beside the default it replaces', async () => {
  const file = tmpFile();
  assert.equal(upsertConnectionFrom({ kind: 'pi-override', provider: 'openai', baseUrl: 'https://relay.example/v1' }, { file }).ok, true);
  const endpoint = await piProviderEndpoint('openai', { file, builtinBaseUrls });
  assert.equal(endpoint.baseUrl, 'https://relay.example/v1');
  assert.equal(endpoint.defaultBaseUrl, 'https://api.openai.com/v1');
  assert.equal(endpoint.overrideKeyed, false);
});

test('an override that carries its own key says so without returning it', async () => {
  const file = tmpFile();
  upsertConnectionFrom({ kind: 'pi-override', provider: 'deepseek', baseUrl: 'https://relay.example', key: 'sentinel-key' }, { file });
  const endpoint = await piProviderEndpoint('deepseek', { file, builtinBaseUrls });
  assert.equal(endpoint.overrideKeyed, true);
  assert.ok(!JSON.stringify(endpoint).includes('sentinel-key'));
});

test('a custom provider is edited with its definition, not here', async () => {
  const file = tmpFile();
  upsertConnectionFrom({
    kind: 'pi-custom', provider: 'my-vllm', api: 'openai-completions', baseUrl: 'http://127.0.0.1:8100', models: ['m'],
  }, { file });
  const endpoint = await piProviderEndpoint('my-vllm', { file, builtinBaseUrls });
  assert.equal(endpoint.editable, false);
  assert.equal(endpoint.baseUrl, 'http://127.0.0.1:8100');
});

test('a provider PI gives no single URL has no default', async () => {
  const endpoint = await piProviderEndpoint('amazon-bedrock', { file: tmpFile(), builtinBaseUrls });
  assert.equal(endpoint.defaultBaseUrl, null);
  assert.equal(endpoint.editable, true);
});

test('the built-in URLs come from a runtime over an empty scratch dir, which is removed after', async () => {
  let seen: string | undefined;
  const load = async (options?: { authPath?: string }): Promise<PiRuntimeLoadResult> => {
    seen = options?.authPath;
    fs.writeFileSync(seen!, '{}');
    return {
      available: true, version: null, entry: 'pi', error: null, readStoredCredential: () => undefined,
      runtime: {
        getProviders: () => [
          { id: 'openai', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', auth: {} },
          { id: 'amazon-bedrock', name: 'Bedrock', auth: {} },
        ],
      } as unknown as Extract<PiRuntimeLoadResult, { available: true }>['runtime'],
    };
  };
  const urls = await readBuiltinBaseUrls(load);
  assert.deepEqual([...urls], [['openai', 'https://api.openai.com/v1']]);
  assert.ok(seen && seen.startsWith(os.tmpdir()));
  assert.equal(fs.existsSync(path.dirname(seen!)), false);
});

test('a runtime that cannot load gives no built-in URLs rather than failing', async () => {
  const urls = await readBuiltinBaseUrls(async () => ({
    available: false, version: null, entry: null, error: 'gone', runtime: null, readStoredCredential: null,
  }));
  assert.equal(urls.size, 0);
});

test('the bundled PI catalog names OpenAI\'s own URL', async () => {
  const urls = await readBuiltinBaseUrls();
  assert.match(urls.get('openai') ?? '', /^https:\/\/api\.openai\.com/);
}, 30_000);
