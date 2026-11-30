import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { IDS, startFakeApi, VALID_TOKEN, type FakeApi } from './fake-api.js';
import { startMcp, type TestMcp } from './helpers.js';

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
beforeEach(() => api.reset());

const call = async (name: string, args: Record<string, unknown>) => {
  const result = await client.callTool({ name, arguments: args });
  return {
    isError: Boolean(result.isError),
    text: (result.content as { text: string }[])[0]!.text,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    data: result.structuredContent as Record<string, any> | undefined,
  };
};
const apiPaths = () =>
  api.requests.map((r) => r.path).filter((p) => !p.startsWith('/api/projects'));

describe('Code Report and CVE tools', () => {
  it('are listed as read-only', async () => {
    const { tools } = await client.listTools();
    for (const name of [
      'list_projects',
      'list_services',
      'get_code_report',
      'list_service_cves',
      'list_technology_cves',
      'get_cve',
      'get_cve_watchlist',
    ]) {
      const tool = tools.find((t) => t.name === name);
      expect(tool, name).toBeDefined();
      expect(tool!.annotations?.readOnlyHint, name).toBe(true);
      expect(tool!.annotations?.openWorldHint, name).toBe(false);
      expect(tool!.title, name).toBeTruthy();
    }
  });

  describe('list_services', () => {
    it('resolves org/project and summarises risk', async () => {
      const r = await call('list_services', { project: 'acme/billing' });
      expect(r.isError).toBe(false);
      expect(r.text).toContain('acme/billing: 2 servicios');
      expect(r.text).toContain('billing-api: riesgo 72, 2 críticas, 3 altas, 5 medias, 1 baja');
      expect(r.text).toContain('billing-worker: sin análisis');
      expect(apiPaths()).toEqual([`/api/code-report/services?projectId=${IDS.acmeBilling}`]);
    });

    it('accepts an id, paginates and passes limit/cursor', async () => {
      const first = await call('list_services', { project: IDS.acmeBilling, limit: 1 });
      expect(first.data!.services).toHaveLength(1);
      expect(first.data!.nextCursor).toBeTruthy();
      expect(first.text).toContain('hay más: usa cursor');
      const second = await call('list_services', {
        project: IDS.acmeBilling,
        limit: 1,
        cursor: first.data!.nextCursor,
      });
      expect(second.data!.services[0].name).toBe('billing-worker');
      expect(second.data!.nextCursor).toBeNull();
      expect(api.requests.at(-1)!.path).toContain('limit=1&cursor=');
    });

    it('reports an ambiguous slug and an unknown project', async () => {
      const ambiguous = await call('list_services', { project: 'billing' });
      expect(ambiguous.isError).toBe(true);
      expect(ambiguous.text).toMatch(/ambiguous/);
      expect(ambiguous.text).toContain('acme/billing');
      const unknown = await call('list_services', { project: 'acme/nope' });
      expect(unknown.isError).toBe(true);
      expect(unknown.text).toMatch(/not found/);
    });
  });

  describe('get_code_report', () => {
    it('summarises score, severities, policy and monitors by slug', async () => {
      const r = await call('get_code_report', { service: 'acme/billing/billing-api' });
      expect(r.isError).toBe(false);
      expect(r.text).toContain(
        'acme/billing/billing-api: riesgo 72 (más alto = peor), 2 críticas, 3 altas, 5 medias, 1 baja · política INCUMPLIDA (1 regla)',
      );
      expect(r.text).toContain('main@abc1234');
      expect(r.text).toContain('Monitores caídos: billing-api');
      expect(r.data!.report.securityPolicy.failedRules[0].rule).toBe('critical');
      expect(apiPaths()).toEqual([
        `/api/code-report/services?projectId=${IDS.acmeBilling}&limit=100`,
        `/api/code-report/services/${IDS.svcBillingApi}`,
      ]);
    });

    it('accepts an id without resolving', async () => {
      const r = await call('get_code_report', { service: IDS.svcWebFront });
      expect(r.text).toContain('web-front: riesgo 95');
      expect(r.text).toContain('política CUMPLIDA');
      expect(apiPaths()).toEqual([`/api/code-report/services/${IDS.svcWebFront}`]);
    });

    it('handles a service never analysed', async () => {
      const r = await call('get_code_report', { service: 'acme/billing/billing-worker' });
      expect(r.isError).toBe(false);
      expect(r.text).toContain('sin análisis');
    });

    it('errors: unknown service, 403, 404, 429', async () => {
      const unknown = await call('get_code_report', { service: 'acme/billing/nope' });
      expect(unknown.isError).toBe(true);
      expect(unknown.text).toContain('billing-api');
      const bad = await call('get_code_report', { service: 'billing-api' });
      expect(bad.isError).toBe(true);
      expect(bad.text).toMatch(/org\/project\/service/);

      api.failNext({ status: 403, code: 'forbidden', error: 'Forbidden' });
      expect((await call('get_code_report', { service: IDS.svcWebFront })).text).toMatch(
        /^Sin permiso/,
      );
      const notFound = await call('get_code_report', { service: IDS.acmeBilling });
      expect(notFound.isError).toBe(true);
      expect(notFound.text).toMatch(/No encontrado o sin acceso/);
      api.failNext({ status: 429, code: 'rate_limited', headers: { 'Retry-After': '3' } });
      expect((await call('get_code_report', { service: IDS.svcWebFront })).text).toMatch(
        /reintenta en 3 s/,
      );
    });
  });

  describe('list_service_cves', () => {
    it('sends severity and fixable as query and summarises', async () => {
      const r = await call('list_service_cves', {
        service: 'acme/billing/billing-api',
        severity: ['critical', 'high'],
        fixable: true,
      });
      expect(r.isError).toBe(false);
      const req = api.requests.at(-1)!;
      expect(req.path).toBe(
        `/api/code-report/services/${IDS.svcBillingApi}/vulnerabilities?severity=critical%2Chigh&fixable=true`,
      );
      expect(r.data!.vulnerabilities.map((v: { id: string }) => v.id)).toEqual(['CVE-2026-0001']);
      expect(r.text).toContain('1 CVE (1 crítica, 1 en KEV)');
    });

    it('paginates', async () => {
      const first = await call('list_service_cves', { service: IDS.svcBillingApi, limit: 1 });
      expect(first.data!.nextCursor).toBeTruthy();
      expect(first.text).toContain('hay más: usa cursor');
      const second = await call('list_service_cves', {
        service: IDS.svcBillingApi,
        limit: 1,
        cursor: first.data!.nextCursor,
      });
      expect(second.data!.vulnerabilities[0].id).toBe('CVE-2026-0003');
    });

    it('empty result and invalid severity', async () => {
      const empty = await call('list_service_cves', { service: IDS.svcWebFront });
      expect(empty.text).toContain('ninguna vulnerabilidad');
      const invalid = await client.callTool({
        name: 'list_service_cves',
        arguments: { service: IDS.svcWebFront, severity: ['nope'] },
      });
      expect(invalid.isError).toBe(true);
    });
  });

  describe('list_technology_cves', () => {
    it('resolves the organization and sends the filters', async () => {
      const r = await call('list_technology_cves', {
        organization: 'acme',
        technology: 'nodejs',
        severity: 'high',
        kev: true,
        affects_me: true,
        limit: 5,
      });
      expect(r.isError).toBe(false);
      expect(api.requests.at(-1)!.path).toBe(
        `/api/cves/feed?organizationId=${IDS.orgAcme}&technology=nodejs&severity=high&kev=true&affectsMe=true&limit=5`,
      );
      expect(r.text).toContain('1 CVE en acme (1 crítica, 1 en KEV, 1 te afecta en esta página)');
      expect(r.data!.cves[0].id).toBe('CVE-2026-0001');
    });

    it('paginates with total', async () => {
      const first = await call('list_technology_cves', { organization: IDS.orgAcme, limit: 1 });
      expect(first.text).toContain('2 CVEs en acme');
      expect(first.text).toContain('hay más: usa cursor');
      const second = await call('list_technology_cves', {
        organization: 'acme',
        limit: 1,
        cursor: first.data!.nextCursor,
      });
      expect(second.data!.cves[0].id).toBe('CVE-2026-0002');
      expect(second.data!.nextCursor).toBeNull();
    });

    it('feed disabled is not an error', async () => {
      api.route('GET', /^\/api\/cves\/feed$/, () => ({
        body: { feedEnabled: false, items: [], nextCursor: null, total: 0 },
      }));
      const r = await call('list_technology_cves', { organization: 'acme' });
      expect(r.isError).toBe(false);
      expect(r.text).toContain('El feed de CVEs por tecnología está desactivado en esta instancia');
      expect(r.data!.feedEnabled).toBe(false);
    });

    it('affects_me without permission gives a useful 403', async () => {
      api.route('GET', /^\/api\/cves\/feed$/, () => ({
        status: 403,
        body: {
          error: 'affectsMe requires organization:projects:read',
          code: 'forbidden',
        },
      }));
      const r = await call('list_technology_cves', { organization: 'acme', affects_me: true });
      expect(r.isError).toBe(true);
      expect(r.text).toBe('Sin permiso: affectsMe requires organization:projects:read');
    });

    it('unknown organization and 429', async () => {
      const unknown = await call('list_technology_cves', { organization: 'nope' });
      expect(unknown.isError).toBe(true);
      expect(unknown.text).toContain('Known organizations: acme, globex');
      api.failNext({ status: 429, code: 'rate_limited' });
      const limited = await call('list_technology_cves', { organization: 'acme' });
      expect(limited.text).toMatch(/Límite de peticiones/);
    });
  });

  describe('get_cve', () => {
    it('returns the detail', async () => {
      const r = await call('get_cve', { id: 'CVE-2026-0001', organization: 'acme' });
      expect(r.isError).toBe(false);
      expect(api.requests.at(-1)!.path).toBe(
        `/api/cves/CVE-2026-0001?organizationId=${IDS.orgAcme}`,
      );
      expect(r.text).toContain('CVE-2026-0001: severidad critical · CVSS 9.8 · en KEV');
      expect(r.data!.cve.id).toBe('CVE-2026-0001');
    });

    it('lists affected services as org/project/service and trims references', async () => {
      const base = api.db.cves[0]!;
      api.db.cveDetails['CVE-2026-0001'] = {
        feedEnabled: true,
        ...base,
        title: 'Prototype pollution',
        cvssVector: null,
        epssPercentile: null,
        kevAddedAt: null,
        cwe: [],
        fixedVersions: ['4.17.21'],
        affected: [],
        references: Array.from({ length: 30 }, (_, i) => ({ url: `https://x/${i}` })),
        details: 'x'.repeat(5000),
        affectedServices: [
          {
            projectId: IDS.acmeBilling,
            projectSlug: 'billing',
            projectName: 'Billing',
            serviceId: IDS.svcBillingApi,
            serviceSlug: 'billing-api',
            serviceName: 'billing-api',
          },
        ],
      };
      const r = await call('get_cve', { id: 'CVE-2026-0001', organization: 'acme' });
      expect(r.text).toContain('Afecta a: acme/billing/billing-api');
      expect(r.text).toContain('arreglada en 4.17.21');
      expect(r.data!.cve.references).toHaveLength(10);
      expect(r.data!.cve.details.length).toBeLessThanOrEqual(1000);
    });

    it('404 and feed disabled', async () => {
      const missing = await call('get_cve', { id: 'CVE-1999-0', organization: 'acme' });
      expect(missing.isError).toBe(true);
      expect(missing.text).toMatch(/No encontrado/);
      api.route('GET', /^\/api\/cves\/([^/]+)$/, () => ({
        body: { feedEnabled: false, cve: null },
      }));
      const off = await call('get_cve', { id: 'CVE-2026-0001', organization: 'acme' });
      expect(off.isError).toBe(false);
      expect(off.text).toContain('desactivado');
    });
  });

  describe('get_cve_watchlist', () => {
    it('lists watched technologies', async () => {
      const r = await call('get_cve_watchlist', { organization: 'acme' });
      expect(r.text).toContain('acme vigila 1 tecnología: Node.js (nodejs)');
      expect(api.requests.at(-1)!.path).toBe(`/api/cves/watchlist?organizationId=${IDS.orgAcme}`);
    });
  });
});
