import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { GitOpsApiError } from '../src/api/client.js';
import { startFakeApi, VALID_TOKEN, type FakeApi } from './fake-api.js';
import { makeClient } from './helpers.js';

let api: FakeApi;
beforeAll(async () => (api = await startFakeApi()));
afterAll(() => api.close());
beforeEach(() => api.reset());

describe('GitOpsApiClient', () => {
  it('forwards the token as is and sends the standard headers', async () => {
    await makeClient(api).get('/api/projects', { limit: 2 });
    const req = api.requests[0]!;
    expect(req.authorization).toBe(`Bearer ${VALID_TOKEN}`);
    expect(req.accept).toBe('application/json');
    expect(req.userAgent).toMatch(/^gitops-mcp\/\d/);
    expect(req.path).toBe('/api/projects?limit=2');
  });

  it('POST always sends application/json and a JSON body ({} by default)', async () => {
    const id = api.db.monitors[0]!.id;
    await makeClient(api).post(`/api/monitoring/monitors/${id}/test`);
    const req = api.requests[0]!;
    expect(req.method).toBe('POST');
    expect(req.contentType).toBe('application/json');
    expect(req.accept).toBe('application/json');
    expect(req.body).toEqual({});
  });

  it('the fake API rejects a POST that is not JSON (CSRF guard)', async () => {
    const res = await fetch(`${api.url}/api/monitoring/monitors`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${VALID_TOKEN}` },
    });
    expect(res.status).toBe(403);
  });

  it('retries GET on 503 respecting Retry-After, then succeeds', async () => {
    api.failNext({ status: 503, code: 'forbidden', headers: { 'Retry-After': '0' } }, 2);
    const res = await makeClient(api).get<{ items: unknown[] }>('/api/projects');
    expect(res.items.length).toBe(3);
    expect(api.requests).toHaveLength(3);
  });

  it('gives up after 2 retries', async () => {
    api.failNext({ status: 502 }, 5);
    await expect(makeClient(api).get('/api/projects')).rejects.toMatchObject({ status: 502 });
    expect(api.requests).toHaveLength(3);
  });

  it('does not retry POST', async () => {
    api.failNext({ status: 503 }, 3);
    await expect(makeClient(api).post('/api/monitoring/monitors', {})).rejects.toBeInstanceOf(
      GitOpsApiError,
    );
    expect(api.requests).toHaveLength(1);
  });

  it('does not retry 4xx', async () => {
    api.failNext({ status: 404, code: 'not_found' }, 3);
    await expect(makeClient(api).get('/api/projects')).rejects.toMatchObject({ status: 404 });
    expect(api.requests).toHaveLength(1);
  });

  it('maps errors: status, code, fieldErrors, retryAfter', async () => {
    api.failNext({
      status: 400,
      code: 'validation_failed',
      error: 'Invalid monitor',
      errors: { url: 'monitoring.errors.invalid_url' },
    });
    await expect(makeClient(api).get('/x')).rejects.toMatchObject({
      status: 400,
      code: 'validation_failed',
      message: 'Invalid monitor',
      fieldErrors: { url: 'monitoring.errors.invalid_url' },
    });
    api.failNext({ status: 429, code: 'rate_limited', headers: { 'Retry-After': '30' } });
    await expect(makeClient(api).get('/x')).rejects.toMatchObject({
      status: 429,
      code: 'rate_limited',
      retryAfter: 30,
    });
  });

  it('maps a 401 from a bad token', async () => {
    await expect(
      makeClient(api, { authorization: 'Bearer nope' }).get('/api/projects'),
    ).rejects.toMatchObject({ status: 401, code: 'unauthorized' });
  });

  it('times out with an AbortController-based timeout', async () => {
    const slow = await startSlowServer();
    try {
      const client = makeClient(api, { baseUrl: slow.url, timeoutMs: 50, retries: 0 });
      await expect(client.get('/x')).rejects.toMatchObject({ status: 504, code: 'timeout' });
    } finally {
      await slow.close();
    }
  });

  it('maps a network failure to 502 after retries', async () => {
    const client = makeClient(api, { baseUrl: 'http://127.0.0.1:1', timeoutMs: 500 });
    await expect(client.get('/x')).rejects.toMatchObject({ status: 502, code: 'network_error' });
  });
});

async function startSlowServer() {
  const { createServer } = await import('node:http');
  const server = createServer(() => {
    /* never responds */
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as import('node:net').AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}
