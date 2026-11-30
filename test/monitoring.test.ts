import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { IDS, startFakeApi, VALID_TOKEN, type FakeApi } from './fake-api.js';
import { startMcp, type TestMcp } from './helpers.js';
import { deriveMonitorName } from '../src/tools/monitoring.js';

let api: FakeApi;
let mcp: TestMcp;
let client: Client;
beforeAll(async () => {
  api = await startFakeApi();
  mcp = await startMcp(api);
  client = new Client({ name: 'test', version: '1' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${mcp.url}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${VALID_TOKEN}` } },
    }),
  );
});
afterAll(async () => {
  await client.close();
  await mcp.close();
  await api.close();
});
beforeEach(() => {
  api.reset();
});

type Data = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const call = async (name: string, args: Record<string, unknown>) => {
  const r = await client.callTool({ name, arguments: args });
  return {
    isError: Boolean(r.isError),
    text: (r.content as { text: string }[])[0]!.text,
    data: r.structuredContent as Data | undefined,
  };
};
const failOnCreate = (f: { status: number; code: string; errors?: Record<string, string> }) =>
  api.route('POST', /^\/api\/monitoring\/monitors$/, () => ({
    status: f.status,
    body: { error: 'x', code: f.code, ...(f.errors ? { errors: f.errors } : {}) },
  }));
const posts = () => api.requests.filter((r) => r.method === 'POST');

describe('monitoring tools: listing', () => {
  it('has the right annotations', async () => {
    const { tools } = await client.listTools();
    const by = (n: string) => tools.find((t) => t.name === n)!;
    for (const n of ['get_monitoring_status', 'list_monitors', 'get_monitor']) {
      expect(by(n).annotations?.readOnlyHint).toBe(true);
    }
    expect(by('create_monitor').annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    });
    expect(by('test_monitor').annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
    });
    const props = Object.keys(
      (by('create_monitor').inputSchema as { properties: Record<string, unknown> }).properties,
    );
    expect(props).toEqual(
      expect.arrayContaining([
        'project',
        'url',
        'name',
        'method',
        'interval',
        'timeout',
        'expected_status',
        'service',
      ]),
    );
    expect(props).not.toContain('headers');
    expect(props).not.toContain('body');
  });
});

describe('get_monitoring_status', () => {
  it('summarises a project', async () => {
    const r = await call('get_monitoring_status', { project: 'acme/billing' });
    expect(r.isError).toBe(false);
    expect(r.text).toMatch(
      /^acme\/billing: 0 up, 1 down \(billing-api desde hace .+: HTTP 503\) · 0 degradados/,
    );
    expect(r.data).toMatchObject({ down: 1, total: 1 });
    expect(
      api.requests.some((q) =>
        q.path.startsWith(`/api/monitoring/status?projectId=${IDS.acmeBilling}`),
      ),
    ).toBe(true);
  });

  it('summarises a service by filtering the monitors', async () => {
    const r = await call('get_monitoring_status', { service: 'acme/billing/billing-api' });
    expect(r.isError).toBe(false);
    expect(r.text).toContain('acme/billing/billing-api: 0 up, 1 down (billing-api desde hace');
    expect(
      api.requests.some(
        (q) =>
          q.path.includes(`/api/monitoring/monitors?`) &&
          q.path.includes(`serviceId=${IDS.svcBillingApi}`),
      ),
    ).toBe(true);
  });

  it('service without monitors', async () => {
    const r = await call('get_monitoring_status', { service: 'acme/billing/billing-worker' });
    expect(r.text).toContain('no hay monitores');
  });

  it('requires exactly one of project or service', async () => {
    const none = await call('get_monitoring_status', {});
    expect(none.isError).toBe(true);
    expect(none.text).toMatch(/project.*service/);
    const both = await call('get_monitoring_status', {
      project: 'acme/billing',
      service: 'acme/billing/billing-api',
    });
    expect(both.isError).toBe(true);
    expect(both.text).toMatch(/solo uno/);
    expect(api.requests.filter((q) => q.path.includes('/monitoring/'))).toHaveLength(0);
  });

  it('module_disabled gives an actionable message', async () => {
    const r = await call('get_monitoring_status', { project: 'globex/billing' });
    expect(r.isError).toBe(true);
    expect(r.text).toBe(
      'Monitoring no está activado en este proyecto; actívalo en Ajustes del proyecto.',
    );
  });
});

describe('list_monitors / get_monitor', () => {
  it('lists the monitors of a project', async () => {
    const r = await call('list_monitors', { project: 'acme/web' });
    expect(r.text).toContain('1 monitor en acme/web: web (up, uptime 24h 100%)');
    expect(r.data?.monitors).toHaveLength(1);
    expect(r.data?.nextCursor).toBeNull();
  });

  it('filters by service', async () => {
    const r = await call('list_monitors', {
      project: 'acme/billing',
      service: 'acme/billing/billing-api',
    });
    expect(r.data?.monitors).toHaveLength(1);
    const none = await call('list_monitors', {
      project: 'acme/billing',
      service: 'acme/billing/billing-worker',
    });
    expect(none.text).toContain('No hay monitores');
    const wrong = await call('list_monitors', {
      project: 'acme/web',
      service: 'acme/billing/billing-api',
    });
    expect(wrong.isError).toBe(true);
  });

  it('gets a monitor with uptime percentages and the open incident', async () => {
    const r = await call('get_monitor', { id: IDS.monBillingApi });
    expect(r.isError).toBe(false);
    expect(r.text).toContain('uptime 24h 91.5% · 7d 99.9% · 30d 99.95%');
    expect(r.text).toContain('incidente abierto (down) desde hace');
    expect(r.data?.openIncident?.cause).toBe('HTTP 503');
  });

  it('never exposes header values or body, only names/flags', async () => {
    const m = api.db.monitors[1]!;
    Object.assign(m, { hasHeaders: true, headerNames: ['Authorization'], hasBody: true });
    Object.assign(m, {
      headers: [{ name: 'Authorization', value: 'SECRET-VALUE' }],
      body: 'SECRET-BODY',
    });
    const r = await call('get_monitor', { id: m.id });
    expect(r.text).toContain('cabeceras: Authorization (valores ocultos)');
    expect(r.text).not.toContain('SECRET');
    expect(JSON.stringify(r.data)).not.toContain('SECRET');
    Object.assign(m, { hasHeaders: false, headerNames: [], hasBody: false });
  });

  it('404 is readable', async () => {
    const r = await call('get_monitor', { id: 'nope' });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/No encontrado/);
  });
});

describe('create_monitor', () => {
  it('maps inputs to the API field names', async () => {
    const r = await call('create_monitor', {
      project: 'acme/billing',
      url: 'https://api.acme.com/health/',
      method: 'HEAD',
      interval: 120,
      timeout: 5,
      expected_status: '200-299',
      service: 'acme/billing/billing-worker',
    });
    expect(r.isError).toBe(false);
    expect(r.text).toContain(
      'Monitor creado: api.acme.com/health (HEAD https://api.acme.com/health/ cada 120 s) en acme/billing.',
    );
    expect(r.text).toContain('Empezará a chequearse en breve');
    expect(r.text).toContain(r.data!.id);
    expect(posts()).toHaveLength(1);
    expect(posts()[0]!.body).toEqual({
      projectId: IDS.acmeBilling,
      name: 'api.acme.com/health',
      url: 'https://api.acme.com/health/',
      method: 'HEAD',
      serviceId: IDS.svcBillingWorker,
      intervalSeconds: 120,
      timeoutMs: 5000,
      expectedStatus: '200-299',
    });
  });

  it('uses the given name and omits unset optionals', async () => {
    await call('create_monitor', {
      project: 'acme/web',
      url: 'https://web.acme.com',
      name: 'home',
    });
    expect(posts()[0]!.body).toEqual({
      projectId: IDS.acmeWeb,
      name: 'home',
      url: 'https://web.acme.com',
    });
  });

  it('never forwards headers or body, even if the client sends them', async () => {
    const r = await call('create_monitor', {
      project: 'acme/web',
      url: 'https://web.acme.com/x',
      headers: [{ name: 'Authorization', value: 'SECRET' }],
      body: 'SECRET',
    });
    if (!r.isError) {
      expect(posts()).toHaveLength(1);
      expect(Object.keys(posts()[0]!.body as object)).not.toEqual(
        expect.arrayContaining(['headers']),
      );
    }
    for (const p of posts()) {
      expect(JSON.stringify(p.body)).not.toContain('SECRET');
      expect(p.body).not.toHaveProperty('headers');
      expect(p.body).not.toHaveProperty('body');
    }
  });

  it('translates per-field validation errors to input names', async () => {
    const r = await call('create_monitor', {
      project: 'acme/billing',
      url: 'ftp://nope',
      interval: 5,
      timeout: 99,
      method: 'FETCH',
    });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('url: debe ser una URL http o https válida');
    expect(r.text).toContain('interval: fuera de rango; el intervalo va de 30 a 3600 segundos');
    expect(r.text).toContain('timeout: fuera de rango; el timeout va de 1 a 30 segundos');
    expect(r.text).toContain('method: método HTTP no válido');
    expect(r.text).not.toContain('intervalSeconds');
    expect(r.text).not.toContain('monitoring.errors');
  });

  it('explains other known codes and unknown ones', async () => {
    failOnCreate({
      status: 400,
      code: 'validation_failed',
      errors: {
        expectedStatus: 'monitoring.errors.invalid_expected_status',
        serviceId: 'monitoring.errors.service_not_found',
        name: 'monitoring.errors.weird_code',
      },
    });
    const r = await call('create_monitor', { project: 'acme/web', url: 'https://web.acme.com' });
    expect(r.text).toContain('expected_status: usa códigos HTTP 100-599');
    expect(r.text).toContain('service: el servicio no existe en este proyecto');
    expect(r.text).toContain('name: no válido (weird_code)');
  });

  it('module_disabled', async () => {
    const r = await call('create_monitor', {
      project: 'globex/billing',
      url: 'https://x.example.com',
    });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('Monitoring no está activado en este proyecto');
  });

  it('mcp_monitor_secrets_not_allowed explains v1', async () => {
    failOnCreate({ status: 400, code: 'mcp_monitor_secrets_not_allowed' });
    const r = await call('create_monitor', { project: 'acme/web', url: 'https://web.acme.com' });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/no admite cabeceras ni body/);
  });
});

describe('test_monitor', () => {
  it('runs the check and sends a JSON body', async () => {
    const r = await call('test_monitor', { id: IDS.monWeb });
    expect(r.isError).toBe(false);
    expect(r.text).toContain('Chequeo de prueba: up · HTTP 200 · 42 ms');
    expect(r.data).toMatchObject({ status: 'up', httpStatus: 200, latencyMs: 42 });
    expect(posts()[0]).toMatchObject({
      path: `/api/monitoring/monitors/${IDS.monWeb}/test`,
      contentType: expect.stringContaining('application/json'),
      body: {},
    });
  });

  it('down result and 404', async () => {
    expect((await call('test_monitor', { id: IDS.monBillingApi })).text).toContain(
      'down · HTTP 503',
    );
    const r = await call('test_monitor', { id: 'nope' });
    expect(r.isError).toBe(true);
  });
});

describe('deriveMonitorName', () => {
  it('uses host and path', () => {
    expect(deriveMonitorName('https://api.acme.com/v1/health')).toBe('api.acme.com/v1/health');
    expect(deriveMonitorName('https://acme.com/')).toBe('acme.com');
    expect(deriveMonitorName('nonsense')).toBe('nonsense');
  });
});
