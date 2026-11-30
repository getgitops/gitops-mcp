import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startFakeApi, VALID_TOKEN, type FakeApi } from './fake-api.js';
import { startMcp, type TestMcp } from './helpers.js';

let api: FakeApi;
let mcp: TestMcp;
beforeAll(async () => {
  api = await startFakeApi();
  mcp = await startMcp(api);
});
afterAll(async () => {
  await mcp.close();
  await api.close();
});

const initBody = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 't', version: '1' },
  },
};
const post = (headers: Record<string, string>) =>
  fetch(`${mcp.url}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: JSON.stringify(initBody),
  });

describe('http', () => {
  it('GET /healthz', async () => {
    const res = await fetch(`${mcp.url}/healthz`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it('401 without Bearer, with WWW-Authenticate and a JSON-RPC error', async () => {
    for (const headers of [{} as Record<string, string>, { Authorization: 'Basic abc' }]) {
      const res = await post(headers);
      expect(res.status).toBe(401);
      expect(res.headers.get('www-authenticate')).toBe('Bearer realm="gitops-mcp"');
      const body = (await res.json()) as { jsonrpc: string; error: { code: number } };
      expect(body.jsonrpc).toBe('2.0');
      expect(body.error.code).toBeLessThan(0);
    }
  });

  it('GET and DELETE /mcp are 405', async () => {
    for (const method of ['GET', 'DELETE']) {
      const res = await fetch(`${mcp.url}/mcp`, { method });
      expect(res.status).toBe(405);
    }
  });

  it('accepts a valid Bearer', async () => {
    const res = await post({ Authorization: `Bearer ${VALID_TOKEN}` });
    expect(res.status).toBe(200);
    expect(res.headers.get('mcp-session-id')).toBeNull();
  });
});

describe('e2e with the MCP SDK client', () => {
  const connect = async (token = VALID_TOKEN) => {
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${mcp.url}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      }),
    );
    return client;
  };

  it('lists tools and calls list_projects; the token reaches the API', async () => {
    api.requests.length = 0;
    const client = await connect();
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === 'list_projects');
    expect(tool?.annotations?.readOnlyHint).toBe(true);

    const result = await client.callTool({ name: 'list_projects', arguments: {} });
    expect(result.isError).toBeFalsy();
    const text = (result.content as { text: string }[])[0]!.text;
    expect(text).toContain('3 proyectos: acme/billing, acme/web, globex/billing');
    expect((result.structuredContent as { projects: unknown[] }).projects).toHaveLength(3);
    expect(api.requests.every((r) => r.authorization === `Bearer ${VALID_TOKEN}`)).toBe(true);
    await client.close();
  });

  it('filters by organization slug', async () => {
    const client = await connect();
    const result = await client.callTool({
      name: 'list_projects',
      arguments: { organization: 'globex' },
    });
    expect((result.content as { text: string }[])[0]!.text).toContain('1 proyecto: globex/billing');
    await client.close();
  });

  it('turns API errors into readable tool errors', async () => {
    const client = await connect();
    const result = await client.callTool({
      name: 'list_projects',
      arguments: { organization: 'nope' },
    });
    expect(result.isError).toBe(true);
    expect((result.content as { text: string }[])[0]!.text).toMatch(/Organization not found/);

    api.failNext({ status: 429, code: 'rate_limited', headers: { 'Retry-After': '7' } });
    const limited = await client.callTool({ name: 'list_projects', arguments: {} });
    expect((limited.content as { text: string }[])[0]!.text).toMatch(/reintenta en 7 s/);
    await client.close();
  });

  it('a revoked token gives a readable tool error', async () => {
    const client = await connect('gvs_revoked');
    const result = await client.callTool({ name: 'list_projects', arguments: {} });
    expect(result.isError).toBe(true);
    expect((result.content as { text: string }[])[0]!.text).toMatch(/token inválido o revocado/i);
    await client.close();
  });

  it('never logs the token', () => {
    expect(mcp.logs.length).toBeGreaterThan(0);
    const all = mcp.logs.join('\n');
    expect(all).not.toContain(VALID_TOKEN);
    expect(all).not.toContain('gvs_revoked');
    expect(all).not.toMatch(/bearer/i);
    expect(all).not.toMatch(/authorization/i);
  });
});
