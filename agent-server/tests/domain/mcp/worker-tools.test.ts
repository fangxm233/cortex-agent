import { test } from 'vitest';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { MCP_TOOLS_BY_SERVER } from '../../../src/core/mcp-tool-gate.js';
import { createBundledServer } from '../../../src/domain/mcp/bundled-server.js';
import { toolContextFromEnv } from '../../../src/domain/mcp/tools/context.js';

test('cortex-workers registers the four worker tools, each proxied to /webhook/team for its session', async () => {
  const received: Array<{ url: string; body: any }> = [];
  const http = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      received.push({ url: req.url ?? '', body });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body.action === 'stop'
        ? { success: false, error: 'no worker named "x"' }
        : { success: true, data: { text: `did ${body.action}` } }));
    });
  });
  await new Promise<void>(r => http.listen(0, '127.0.0.1', r));
  const port = (http.address() as AddressInfo).port;
  const server = await createBundledServer(['cortex-workers'], toolContextFromEnv({
    CORTEX_UI_PORT: String(port), CORTEX_WEBHOOK_TOKEN: 't', CORTEX_SESSION_ID: 'lead-1',
    CORTEX_SUBAGENT_PI_MODELS: JSON.stringify([{ backend: 'pi', provider: 'deepseek', id: 'deepseek-v4-flash' }]),
  }));
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'workers-test', version: '1.0.0' });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  try {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(t => t.name).sort(), [...MCP_TOOLS_BY_SERVER['cortex-workers']].sort());
    const spawn = tools.find(t => t.name === 'worker_spawn')!;
    assert.match(spawn.description!, /bounded work.*use agent/);
    assert.match(spawn.description!, /end your turn/);
    assert.match(spawn.description!, /self-contained prompt/);
    assert.match(spawn.description!, /report with report_to_lead.*answer with worker_send/);
    const props = (spawn.inputSchema as any).properties;
    assert.deepEqual(Object.keys(props).sort(), ['backend', 'model', 'name', 'prompt']);
    assert.deepEqual(props.backend.enum, ['claude', 'pi']);
    assert.match(props.model.description, /^Model override: pi provider\/model\[:thinking\]/);
    assert.match(spawn.description!, /pi: deepseek\/deepseek-v4-flash/, 'the host catalog is listed once');
    assert.doesNotMatch(props.model.description, /deepseek/);
    assert.match(props.model.description, /your model on the same backend/);
    assert.match(props.backend.description, /Default: your backend/);

    const ok = await client.callTool({ name: 'worker_spawn', arguments: { name: 'a', prompt: 'do it' } });
    assert.equal(ok.isError ?? false, false);
    assert.equal((ok.content as any)[0].text, 'did spawn');
    const failed = await client.callTool({ name: 'worker_stop', arguments: { worker: 'x' } });
    assert.equal(failed.isError, true);
    assert.match((failed.content as any)[0].text, /no worker named/);

    assert.deepEqual(received.map(r => [r.url, r.body.action, r.body.sessionId]), [
      ['/webhook/team', 'spawn', 'lead-1'],
      ['/webhook/team', 'stop', 'lead-1'],
    ]);
    assert.equal(received[0].body.prompt, 'do it');
  } finally {
    await client.close();
    await server.close();
    await new Promise<void>(r => http.close(() => r()));
  }
});

test('cortex-worker-report registers only report_to_lead, proxied to /webhook/team for the worker session', async () => {
  const received: any[] = [];
  const http = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      received.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, data: { text: 'Delivered to the lead.' } }));
    });
  });
  await new Promise<void>(r => http.listen(0, '127.0.0.1', r));
  const port = (http.address() as AddressInfo).port;
  const server = await createBundledServer(['cortex-worker-report'], toolContextFromEnv({
    CORTEX_UI_PORT: String(port), CORTEX_WEBHOOK_TOKEN: 't', CORTEX_SESSION_ID: 'worker-1',
  }));
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'worker-report-test', version: '1.0.0' });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  try {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(t => t.name), [...MCP_TOOLS_BY_SERVER['cortex-worker-report']]);
    assert.deepEqual(tools.map(t => t.name), ['report_to_lead']);
    assert.match(tools[0].description!, /this wakes it\. Your final reply does not/);
    assert.deepEqual(Object.keys((tools[0].inputSchema as any).properties ?? {}), ['text']);
    const result = await client.callTool({ name: 'report_to_lead', arguments: { text: 'Eval done: 0.81' } });
    assert.equal((result.content as any)[0].text, 'Delivered to the lead.');
    assert.deepEqual(received.map(b => [b.action, b.sessionId, b.text]), [['report', 'worker-1', 'Eval done: 0.81']]);
  } finally {
    await client.close();
    await server.close();
    await new Promise<void>(r => http.close(() => r()));
  }
});
