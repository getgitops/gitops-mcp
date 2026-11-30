/**
 * In-memory fake of the GitOps public API (ADR 0005) for tests. A real HTTP server on an ephemeral
 * port, so the whole chain (MCP client -> gitops-mcp -> HTTP -> API) is exercised.
 *
 * How to extend (tools of #129 and #130):
 *  - Data: `seed()` returns the seed data; mutate `fake.db` in a test, or add records to the seed.
 *  - Handlers: every endpoint is an entry of `defaultRoutes()` (method + RegExp + handler). Add or
 *    fix routes there, or per test with `fake.route('GET', /^\/api\/foo$/, (req) => ...)` (custom
 *    routes win over the defaults).
 *  - Failures: `fake.failNext(status, { code, error, errors, headers })` answers the next request
 *    with that error (queue); useful for 429/503/400 cases.
 *  - Inspection: `fake.requests` records method, path+query, Authorization and Content-Type.
 *
 * Rules reproduced from the real API: Bearer required (401 `unauthorized`), and the CSRF guard of
 * GitOps (403 to a POST whose Content-Type is not application/json).
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type {
  ApiCveDetail,
  ApiCveFeed,
  ApiCveItem,
  ApiCveWatchlist,
  ApiMonitorDetail,
  ApiMonitoringStatus,
  ApiProject,
  ApiServiceReport,
  ApiVulnerability,
} from '../src/api/types.js';

export const VALID_TOKEN = 'gvs_test_token_123';

export const IDS = {
  orgAcme: '11111111-1111-4111-8111-111111111111',
  orgGlobex: '22222222-2222-4222-8222-222222222222',
  acmeBilling: 'aaaaaaaa-0000-4000-8000-000000000001',
  acmeWeb: 'aaaaaaaa-0000-4000-8000-000000000002',
  globexBilling: 'aaaaaaaa-0000-4000-8000-000000000003',
  svcBillingApi: 'bbbbbbbb-0000-4000-8000-000000000001',
  svcBillingWorker: 'bbbbbbbb-0000-4000-8000-000000000002',
  svcWebFront: 'bbbbbbbb-0000-4000-8000-000000000003',
  monBillingApi: 'cccccccc-0000-4000-8000-000000000001',
  monWeb: 'cccccccc-0000-4000-8000-000000000002',
};

export interface FakeService {
  id: string;
  projectId: string;
  name: string;
  slug: string;
  report: Omit<ApiServiceReport, 'projectId' | 'id' | 'name' | 'slug'>;
  vulnerabilities: ApiVulnerability[];
}

export interface FakeDb {
  projects: ApiProject[];
  services: FakeService[];
  monitors: (ApiMonitorDetail & { projectId: string })[];
  cves: ApiCveItem[];
  cveDetails: Record<string, ApiCveDetail>;
  watchlist: ApiCveWatchlist;
}

const counts = (c: number, h: number, m: number, l: number) => ({
  critical: c,
  high: h,
  medium: m,
  low: l,
  unknown: 0,
});

export function seed(): FakeDb {
  const acme = { id: IDS.orgAcme, slug: 'acme', name: 'Acme Inc' };
  const globex = { id: IDS.orgGlobex, slug: 'globex', name: 'Globex' };
  const monitor = (
    id: string,
    projectId: string,
    name: string,
    status: ApiMonitorDetail['status'],
    serviceId: string | null,
  ): FakeDb['monitors'][number] => ({
    id,
    projectId,
    name,
    method: 'GET',
    url: `https://${name}.example.com/health`,
    serviceId,
    enabled: true,
    status,
    uptime24h: status === 'down' ? 0.915 : 1,
    hasHeaders: false,
    hasBody: false,
    headerNames: [],
    intervalSeconds: 60,
    timeoutMs: 10000,
    expectedStatus: 200,
    uptime: { h24: status === 'down' ? 0.915 : 1, d7: 0.999, d30: 0.9995 },
    openIncident:
      status === 'down'
        ? {
            id: 'inc-1',
            status: 'down',
            cause: 'HTTP 503',
            httpStatus: 503,
            error: null,
            startedAt: '2026-11-30T08:00:00.000Z',
            endedAt: null,
            failedChecks: 3,
          }
        : null,
    incidents: [],
  });
  const cve = (id: string, severity: string, kev: boolean): ApiCveItem => ({
    id,
    aliases: [],
    severity,
    cvss: severity === 'critical' ? 9.8 : 7.5,
    epss: 0.12,
    kev,
    technologies: ['nodejs'],
    summary: `Advisory ${id}`,
    publishedAt: '2026-11-01T00:00:00.000Z',
    modifiedAt: '2026-11-02T00:00:00.000Z',
    affectsMe: id === 'CVE-2026-0001',
  });
  const cves = [cve('CVE-2026-0001', 'critical', true), cve('CVE-2026-0002', 'high', false)];
  return {
    projects: [
      {
        id: IDS.acmeBilling,
        slug: 'billing',
        name: 'Billing',
        organization: acme,
        modules: ['codereport', 'monitoring'],
      },
      {
        id: IDS.acmeWeb,
        slug: 'web',
        name: 'Web',
        organization: acme,
        modules: ['codereport', 'monitoring'],
      },
      {
        id: IDS.globexBilling,
        slug: 'billing',
        name: 'Billing',
        organization: globex,
        modules: ['codereport'],
      },
    ],
    services: [
      {
        id: IDS.svcBillingApi,
        projectId: IDS.acmeBilling,
        name: 'billing-api',
        slug: 'billing-api',
        report: {
          lastAnalysisAt: '2026-11-29T10:00:00.000Z',
          score: 72,
          severityCounts: counts(2, 3, 5, 1),
          policyCompliant: false,
          commit: 'abc1234',
          branch: 'main',
          securityPolicy: {
            status: 'violated',
            compliant: false,
            failedRules: [
              {
                policy: 'default',
                enforcement: 'block',
                rule: 'critical',
                actual: 2,
                limit: 0,
                message: 'Too many critical',
              },
            ],
          },
          monitors: [{ id: IDS.monBillingApi, name: 'billing-api', status: 'down' }],
        },
        vulnerabilities: [
          {
            id: 'CVE-2026-0001',
            package: 'lodash',
            installedVersion: '4.17.0',
            fixedVersion: '4.17.21',
            severity: 'critical',
            kev: true,
            title: 'Prototype pollution',
          },
          {
            id: 'CVE-2026-0003',
            package: 'express',
            installedVersion: '4.0.0',
            fixedVersion: null,
            severity: 'high',
            kev: false,
            title: 'Open redirect',
          },
        ],
      },
      {
        id: IDS.svcBillingWorker,
        projectId: IDS.acmeBilling,
        name: 'billing-worker',
        slug: 'billing-worker',
        report: {
          lastAnalysisAt: null,
          score: null,
          severityCounts: null,
          policyCompliant: null,
          commit: null,
          branch: null,
          securityPolicy: null,
        },
        vulnerabilities: [],
      },
      {
        id: IDS.svcWebFront,
        projectId: IDS.acmeWeb,
        name: 'web-front',
        slug: 'web-front',
        report: {
          lastAnalysisAt: '2026-11-28T10:00:00.000Z',
          score: 95,
          severityCounts: counts(0, 0, 1, 2),
          policyCompliant: true,
          commit: 'def5678',
          branch: 'main',
          securityPolicy: { status: 'passed', compliant: true, failedRules: [] },
        },
        vulnerabilities: [],
      },
    ],
    monitors: [
      monitor(IDS.monBillingApi, IDS.acmeBilling, 'billing-api', 'down', IDS.svcBillingApi),
      monitor(IDS.monWeb, IDS.acmeWeb, 'web', 'up', IDS.svcWebFront),
    ],
    cves,
    cveDetails: {},
    watchlist: {
      feedEnabled: true,
      technologies: [{ id: 'nodejs', name: 'Node.js', kind: 'catalog' }],
      minSeverity: 'medium',
      includeKev: true,
    },
  };
}

// ---- Routing -------------------------------------------------------------------------------

export interface FakeRequest {
  method: string;
  url: URL;
  params: string[];
  body: unknown;
  db: FakeDb;
}
export interface FakeResponse {
  status?: number;
  body: unknown;
  headers?: Record<string, string>;
}
export type Handler = (req: FakeRequest) => FakeResponse;
export interface Route {
  method: string;
  pattern: RegExp;
  handler: Handler;
}

const err = (
  status: number,
  code: string,
  error: string,
  errors?: Record<string, string>,
): FakeResponse => ({
  status,
  body: { error, code, ...(errors ? { errors } : {}) },
});
const notFound = (what: string) => err(404, 'not_found', `${what} not found`);

/** Same shape as the real API: opaque base64url cursor over an offset. */
export function paginate<T>(all: T[], url: URL): FakeResponse {
  const limit = Math.min(Number(url.searchParams.get('limit') ?? 25) || 25, 100);
  const cursor = url.searchParams.get('cursor');
  let offset = 0;
  if (cursor) {
    try {
      offset = (JSON.parse(Buffer.from(cursor, 'base64url').toString()) as { o: number }).o;
    } catch {
      return err(400, 'invalid_cursor', 'Invalid cursor');
    }
  }
  const items = all.slice(offset, offset + limit);
  const next = offset + limit;
  const nextCursor =
    next < all.length ? Buffer.from(JSON.stringify({ o: next })).toString('base64url') : null;
  return { body: { items, nextCursor } };
}

const summaryOf = (s: FakeService) => ({
  id: s.id,
  name: s.name,
  slug: s.slug,
  lastAnalysisAt: s.report.lastAnalysisAt,
  score: s.report.score,
  severityCounts: s.report.severityCounts,
  policyCompliant: s.report.policyCompliant,
});

const monitorSummary = (m: FakeDb['monitors'][number]) => ({
  id: m.id,
  name: m.name,
  method: m.method,
  url: m.url,
  serviceId: m.serviceId,
  enabled: m.enabled,
  status: m.status,
  uptime24h: m.uptime24h,
  hasHeaders: m.hasHeaders,
  hasBody: m.hasBody,
});

export function defaultRoutes(): Route[] {
  return [
    {
      method: 'GET',
      pattern: /^\/api\/whoami$/,
      handler: () => ({
        body: { type: 'mcp', audience: 'mcp', name: 'Test key', oauth: false },
      }),
    },
    {
      method: 'GET',
      pattern: /^\/api\/projects$/,
      handler: ({ url, db }) => {
        const orgId = url.searchParams.get('organizationId');
        if (orgId && !db.projects.some((p) => p.organization.id === orgId))
          return notFound('Organization');
        const rows = db.projects
          .filter((p) => !orgId || p.organization.id === orgId)
          .sort(
            (a, b) =>
              a.organization.slug.localeCompare(b.organization.slug) ||
              (a.slug ?? '').localeCompare(b.slug ?? ''),
          );
        return paginate(rows, url);
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/code-report\/services$/,
      handler: ({ url, db }) => {
        const projectId = url.searchParams.get('projectId');
        if (!projectId) return err(400, 'invalid_request', 'projectId is required');
        if (!db.projects.some((p) => p.id === projectId)) return notFound('Project');
        return paginate(db.services.filter((s) => s.projectId === projectId).map(summaryOf), url);
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/code-report\/services\/([^/]+)$/,
      handler: ({ params, db }) => {
        const s = db.services.find((x) => x.id === params[0]);
        if (!s) return notFound('Service');
        return { body: { ...summaryOf(s), projectId: s.projectId, ...s.report } };
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/code-report\/services\/([^/]+)\/vulnerabilities$/,
      handler: ({ params, url, db }) => {
        const s = db.services.find((x) => x.id === params[0]);
        if (!s) return notFound('Service');
        const sev = url.searchParams.get('severity')?.split(',');
        const fixable = url.searchParams.get('fixable');
        const rows = s.vulnerabilities
          .filter((v) => !sev || sev.includes(v.severity))
          .filter((v) => fixable === null || Boolean(v.fixedVersion) === (fixable === 'true'));
        return paginate(rows, url);
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/monitoring\/monitors$/,
      handler: ({ url, db }) => {
        const projectId = url.searchParams.get('projectId');
        if (!projectId) return err(400, 'invalid_request', 'projectId is required');
        const project = db.projects.find((p) => p.id === projectId);
        if (!project) return notFound('Project');
        if (!project.modules.includes('monitoring'))
          return err(409, 'module_disabled', 'Monitoring is not enabled in this project');
        const serviceId = url.searchParams.get('serviceId');
        return paginate(
          db.monitors
            .filter((m) => m.projectId === projectId && (!serviceId || m.serviceId === serviceId))
            .map(monitorSummary),
          url,
        );
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/monitoring\/monitors\/([^/]+)$/,
      handler: ({ params, db }) => {
        const m = db.monitors.find((x) => x.id === params[0]);
        if (!m) return notFound('Monitor');
        const { projectId: _projectId, ...rest } = m;
        return { body: rest };
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/monitoring\/status$/,
      handler: ({ url, db }) => {
        const projectId = url.searchParams.get('projectId');
        if (!projectId) return err(400, 'invalid_request', 'projectId is required');
        const statusProject = db.projects.find((p) => p.id === projectId);
        if (!statusProject) return notFound('Project');
        if (!statusProject.modules.includes('monitoring'))
          return err(409, 'module_disabled', 'Monitoring is not enabled in this project');
        const rows = db.monitors.filter((m) => m.projectId === projectId);
        const status: ApiMonitoringStatus = {
          up: 0,
          degraded: 0,
          down: 0,
          paused: 0,
          pending: 0,
          total: rows.length,
          openIncidents: [],
        };
        for (const m of rows) {
          status[m.status]++;
          if (m.openIncident) {
            status.openIncidents.push({
              monitorId: m.id,
              name: m.name,
              status: m.openIncident.status,
              since: m.openIncident.startedAt,
              cause: m.openIncident.cause,
            });
          }
        }
        return { body: status };
      },
    },
    {
      method: 'POST',
      pattern: /^\/api\/monitoring\/monitors$/,
      handler: ({ body, db }) => {
        const b = (body ?? {}) as Record<string, unknown>;
        if (b.headers || b.body)
          return err(
            400,
            'mcp_monitor_secrets_not_allowed',
            'MCP keys cannot set monitor headers or body',
          );
        const project = db.projects.find((p) => p.id === b.projectId);
        if (!project) return notFound('Project');
        if (!project.modules.includes('monitoring'))
          return err(409, 'module_disabled', 'Monitoring is not enabled in this project');
        const errors: Record<string, string> = {};
        if (typeof b.name !== 'string' || !b.name) errors.name = 'monitoring.errors.required';
        if (typeof b.url !== 'string' || !/^https?:\/\//.test(b.url))
          errors.url = 'monitoring.errors.invalid_url';
        const interval = b.intervalSeconds;
        if (
          interval !== undefined &&
          (typeof interval !== 'number' || interval < 30 || interval > 3600)
        )
          errors.intervalSeconds = 'monitoring.errors.out_of_range';
        const timeoutMs = b.timeoutMs;
        if (
          timeoutMs !== undefined &&
          (typeof timeoutMs !== 'number' || timeoutMs < 1000 || timeoutMs > 30000)
        )
          errors.timeoutMs = 'monitoring.errors.out_of_range';
        if (
          typeof b.method === 'string' &&
          !/^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/i.test(b.method)
        )
          errors.method = 'monitoring.errors.invalid_method';
        if (Object.keys(errors).length)
          return err(400, 'validation_failed', 'Invalid monitor', errors);
        const created = {
          id: `cccccccc-0000-4000-8000-${String(db.monitors.length + 1).padStart(12, '0')}`,
          projectId: project.id,
          name: b.name as string,
          method: (b.method as string) ?? 'GET',
          url: b.url as string,
          serviceId: (b.serviceId as string) ?? null,
          enabled: true,
          status: 'pending' as const,
          uptime24h: null,
          hasHeaders: false,
          hasBody: false,
          headerNames: [],
          intervalSeconds: (b.intervalSeconds as number) ?? 60,
          timeoutMs: (b.timeoutMs as number) ?? 10000,
          expectedStatus: b.expectedStatus ?? 200,
          uptime: { h24: null, d7: null, d30: null },
          openIncident: null,
          incidents: [],
        };
        db.monitors.push(created);
        const { projectId: _projectId, ...rest } = created;
        return { status: 201, body: rest };
      },
    },
    {
      method: 'POST',
      pattern: /^\/api\/monitoring\/monitors\/([^/]+)\/test$/,
      handler: ({ params, db }) => {
        const m = db.monitors.find((x) => x.id === params[0]);
        if (!m) return notFound('Monitor');
        return {
          body: {
            status: m.status === 'down' ? 'down' : 'up',
            httpStatus: m.status === 'down' ? 503 : 200,
            latencyMs: 42,
            error: null,
          },
        };
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/cves\/watchlist$/,
      handler: ({ url, db }) => {
        const orgId = url.searchParams.get('organizationId');
        if (!orgId) return err(400, 'invalid_request', 'organizationId is required');
        if (!db.projects.some((p) => p.organization.id === orgId)) return notFound('Organization');
        return { body: db.watchlist };
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/cves\/feed$/,
      handler: ({ url, db }) => {
        const orgId = url.searchParams.get('organizationId');
        if (!orgId) return err(400, 'invalid_request', 'organizationId is required');
        if (!db.projects.some((p) => p.organization.id === orgId)) return notFound('Organization');
        const kev = url.searchParams.get('kev');
        const affectsMe = url.searchParams.get('affectsMe');
        const rows = db.cves
          .filter((c) => kev === null || c.kev === (kev === 'true'))
          .filter((c) => affectsMe === null || Boolean(c.affectsMe) === (affectsMe === 'true'));
        const page = paginate(rows, url);
        const feed: ApiCveFeed = {
          feedEnabled: true,
          ...(page.body as { items: ApiCveItem[]; nextCursor: string | null }),
          total: rows.length,
        };
        return { body: feed };
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/cves\/([^/]+)$/,
      handler: ({ params, url, db }) => {
        const orgId = url.searchParams.get('organizationId');
        if (!orgId) return err(400, 'invalid_request', 'organizationId is required');
        const id = decodeURIComponent(params[0]!);
        const detail = db.cveDetails[id];
        if (detail) return { body: detail };
        const item = db.cves.find((c) => c.id === id);
        if (!item) return err(404, 'not_found', 'CVE not found in the feed of the organization');
        return {
          body: {
            feedEnabled: true,
            ...item,
            title: item.summary,
            cvssVector: null,
            epssPercentile: null,
            kevAddedAt: null,
            cwe: [],
            fixedVersions: [],
            affected: [],
            references: [],
            details: item.summary,
          },
        };
      },
    },
  ];
}

// ---- Server --------------------------------------------------------------------------------

export interface RecordedRequest {
  method: string;
  path: string;
  authorization: string | undefined;
  contentType: string | undefined;
  accept: string | undefined;
  userAgent: string | undefined;
  body: unknown;
}

export interface QueuedFailure {
  status: number;
  code?: string;
  error?: string;
  errors?: Record<string, string>;
  headers?: Record<string, string>;
}

export interface FakeApi {
  url: string;
  db: FakeDb;
  requests: RecordedRequest[];
  /** Adds a route that takes precedence over the defaults. */
  route(method: string, pattern: RegExp, handler: Handler): void;
  /** The next `times` requests (any path, after auth) fail with this error. */
  failNext(failure: QueuedFailure, times?: number): void;
  /** Clears queued failures, custom routes and recorded requests. */
  reset(): void;
  close(): Promise<void>;
}

export async function startFakeApi(options: { validTokens?: string[] } = {}): Promise<FakeApi> {
  const validTokens = new Set(options.validTokens ?? [VALID_TOKEN]);
  const db = seed();
  const custom: Route[] = [];
  const defaults = defaultRoutes();
  const failures: QueuedFailure[] = [];
  const requests: RecordedRequest[] = [];

  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body: unknown;
      try {
        body = raw ? JSON.parse(raw) : undefined;
      } catch {
        body = undefined;
      }
      const url = new URL(req.url ?? '/', 'http://fake');
      const method = req.method ?? 'GET';
      requests.push({
        method,
        path: url.pathname + url.search,
        authorization: req.headers.authorization,
        contentType: req.headers['content-type'],
        accept: req.headers.accept,
        userAgent: req.headers['user-agent'],
        body,
      });

      const send = (r: FakeResponse) => {
        res.writeHead(r.status ?? 200, { 'Content-Type': 'application/json', ...r.headers });
        res.end(JSON.stringify(r.body));
      };

      const match = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '');
      if (!match || !validTokens.has(match[1]!)) {
        return send(err(401, 'unauthorized', 'Invalid or missing API key'));
      }
      // CSRF guard of GitOps: a POST must be application/json
      if (
        method === 'POST' &&
        !(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')
      ) {
        return send(err(403, 'forbidden', 'Cross-site POST form submissions are forbidden'));
      }
      const failure = failures.shift();
      if (failure) {
        return send({
          status: failure.status,
          headers: failure.headers,
          body: {
            error: failure.error ?? 'Simulated failure',
            code: failure.code ?? 'forbidden',
            ...(failure.errors ? { errors: failure.errors } : {}),
          },
        });
      }
      for (const route of [...custom, ...defaults]) {
        const m = route.pattern.exec(url.pathname);
        if (route.method === method && m) {
          return send(route.handler({ method, url, params: m.slice(1), body, db }));
        }
      }
      send(notFound('Route'));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}`,
    db,
    requests,
    route: (method, pattern, handler) => void custom.unshift({ method, pattern, handler }),
    failNext: (failure, times = 1) =>
      void failures.push(...Array.from({ length: times }, () => failure)),
    reset: () => {
      failures.length = 0;
      custom.length = 0;
      requests.length = 0;
    },
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
