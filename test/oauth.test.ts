import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { startFakeApi, VALID_TOKEN, type FakeApi } from './fake-api.js';
import { startMcp, type TestMcp } from './helpers.js';

const PUBLIC_URL = 'https://mcp.example.com/mcp';
const METADATA_URL = 'https://mcp.example.com/.well-known/oauth-protected-resource/mcp';

let api: FakeApi;
let mcp: TestMcp;
let plain: TestMcp;
beforeAll(async () => {
  api = await startFakeApi({
    validTokens: [VALID_TOKEN, 'gvs_other_token', 'gvs_fresh_429', 'gvs_fresh_500', 'gvs_net'],
  });
  mcp = await startMcp(api, {
    mcpPublicUrl: PUBLIC_URL,
    authServerUrl: 'https://auth.example.com',
  });
  plain = await startMcp(api);
});
afterAll(async () => {
  await mcp.close();
  await plain.close();
  await api.close();
});
beforeEach(() => api.reset());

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
const post = (base: string, headers: Record<string, string>) =>
  fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: JSON.stringify(initBody),
  });
const whoamiCalls = () => api.requests.filter((r) => r.path === '/api/whoami').length;

describe('protected resource metadata', () => {
  it.each(['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp'])(
    'serves %s',
    async (path) => {
      for (const method of ['GET', 'HEAD']) {
        const res = await fetch(`${mcp.url}${path}`, { method });
        expect(res.status).toBe(200);
        expect(res.headers.get('access-control-allow-origin')).toBe('*');
        if (method === 'GET') {
          expect(await res.json()).toEqual({
            resource: PUBLIC_URL,
            authorization_servers: ['https://auth.example.com'],
            bearer_methods_supported: ['header'],
            scopes_supported: ['mcp'],
            resource_name: 'GitOps',
          });
        }
      }
      const pre = await fetch(`${mcp.url}${path}`, { method: 'OPTIONS' });
      expect(pre.status).toBe(204);
      expect(pre.headers.get('access-control-allow-origin')).toBe('*');
    },
  );

  it('is 404 without MCP_PUBLIC_URL', async () => {
    for (const path of [
      '/.well-known/oauth-protected-resource',
      '/.well-known/oauth-protected-resource/mcp',
    ]) {
      expect((await fetch(`${plain.url}${path}`)).status).toBe(404);
    }
  });
});

describe('config', () => {
  const base = { GITOPS_API_URL: 'https://cloud.example.com/' };

  it('defaults the auth server to the API URL and disables discovery', () => {
    const config = loadConfig(base);
    expect(config.authServerUrl).toBe('https://cloud.example.com');
    expect(config.mcpPublicUrl).toBeUndefined();
  });

  it('strips trailing slashes and validates URLs', () => {
    const config = loadConfig({
      ...base,
      MCP_PUBLIC_URL: 'https://mcp.example.com/mcp/',
      GITOPS_AUTH_SERVER_URL: 'https://auth.example.com/',
    });
    expect(config.mcpPublicUrl).toBe('https://mcp.example.com/mcp');
    expect(config.authServerUrl).toBe('https://auth.example.com');
    expect(() => loadConfig({ ...base, MCP_PUBLIC_URL: 'nope' })).toThrow(/MCP_PUBLIC_URL/);
  });
});

describe('CORS on /mcp', () => {
  it('answers the preflight', async () => {
    const res = await fetch(`${mcp.url}/mcp`, { method: 'OPTIONS' });
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    expect(res.headers.get('access-control-allow-headers')).toBe(
      'Authorization, Content-Type, Mcp-Protocol-Version',
    );
    expect(res.headers.get('access-control-expose-headers')).toBe('WWW-Authenticate');
  });

  it('adds CORS headers to real responses too', async () => {
    const res = await post(mcp.url, {});
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    expect(res.headers.get('access-control-expose-headers')).toBe('WWW-Authenticate');
  });
});

describe('401 with discovery', () => {
  it('points to the metadata when the Bearer is missing', async () => {
    const res = await post(mcp.url, {});
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBe(
      `Bearer realm="gitops-mcp", resource_metadata="${METADATA_URL}"`,
    );
    expect(whoamiCalls()).toBe(0);
  });

  it('is a plain HTTP 401 (not a tool error) when whoami rejects the token', async () => {
    const res = await post(mcp.url, { Authorization: 'Bearer gvs_expired' });
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBe(
      `Bearer realm="gitops-mcp", resource_metadata="${METADATA_URL}"`,
    );
    const body = (await res.json()) as { error: { code: number } };
    expect(body.error.code).toBeLessThan(0);
    expect(whoamiCalls()).toBe(1);
  });

  it('keeps the old header without MCP_PUBLIC_URL', async () => {
    const res = await post(plain.url, {});
    expect(res.headers.get('www-authenticate')).toBe('Bearer realm="gitops-mcp"');
  });
});

describe('token validation', () => {
  const authHeader = { Authorization: 'Bearer gvs_other_token' };

  it('caches successful validations', async () => {
    expect((await post(mcp.url, authHeader)).status).toBe(200);
    expect((await post(mcp.url, authHeader)).status).toBe(200);
    expect(whoamiCalls()).toBe(1);
  });

  it('does not cache failures', async () => {
    await post(mcp.url, { Authorization: 'Bearer gvs_bad' });
    await post(mcp.url, { Authorization: 'Bearer gvs_bad' });
    expect(whoamiCalls()).toBe(2);
  });

  it('works end to end with the SDK client', async () => {
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${mcp.url}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${VALID_TOKEN}` } },
      }),
    );
    const result = await client.callTool({ name: 'list_projects', arguments: {} });
    expect(result.isError).toBeFalsy();
    await client.close();
  });

  it('answers 429 with Retry-After when whoami is rate limited', async () => {
    api.failNext({ status: 429, code: 'rate_limited', headers: { 'Retry-After': '9' } });
    const res = await post(mcp.url, { Authorization: 'Bearer gvs_fresh_429' });
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('9');
  });

  it('answers 503 (not 401) when whoami fails with 500', async () => {
    api.failNext({ status: 500, code: 'internal' });
    const res = await post(mcp.url, { Authorization: 'Bearer gvs_fresh_500' });
    expect(res.status).toBe(503);
    expect(res.headers.get('www-authenticate')).toBeNull();
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toMatch(/unavailable/i);
  });

  it('answers 503 when the API is unreachable', async () => {
    const dead = await startMcp(api, { apiUrl: 'http://127.0.0.1:1', apiTimeoutMs: 500 });
    const res = await post(dead.url, { Authorization: 'Bearer gvs_net' });
    expect(res.status).toBe(503);
    await dead.close();
  });

  it('never logs tokens on the new paths', () => {
    const all = [...mcp.logs, ...plain.logs].join('\n');
    for (const secret of [
      'gvs_expired',
      'gvs_bad',
      'gvs_other_token',
      'gvs_fresh_500',
      VALID_TOKEN,
    ]) {
      expect(all).not.toContain(secret);
    }
    expect(all).not.toMatch(/bearer|authorization/i);
  });
});
