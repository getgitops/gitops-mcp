import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import * as z from 'zod';
import { fetchAll, GitOpsApiError } from '../api/client.js';
import type {
  ApiIncident,
  ApiMonitorDetail,
  ApiMonitoringStatus,
  ApiMonitorSummary,
  ApiMonitorTestResult,
  ApiOpenIncident,
  CreateMonitorBody,
  Page,
} from '../api/types.js';
import {
  projectLabel,
  ResolveError,
  resolveProject,
  resolveService,
  type ResolvedService,
} from '../resolve.js';
import { runTool, type ToolContext } from './context.js';
import { ToolMessageError, toolResult } from './result.js';

// ---- Error translation -------------------------------------------------------------------------

/** API field name -> name of the tool input the agent has to fix. */
const FIELD_TO_INPUT: Record<string, string> = {
  projectId: 'project',
  serviceId: 'service',
  intervalSeconds: 'interval',
  timeoutMs: 'timeout',
  expectedStatus: 'expected_status',
  name: 'name',
  url: 'url',
  method: 'method',
};

const NO_SECRETS =
  'En v1 el MCP no admite cabeceras ni body en los monitores; créalo desde la UI de GitOps ' +
  'o con una clave de API normal.';

/** Explanation (Spanish) of each `monitoring.errors.*` code, with the tool input in context. */
function explainCode(code: string, input: string): string {
  switch (code) {
    case 'required':
      return 'es obligatorio';
    case 'too_long':
      return input === 'name'
        ? 'es demasiado largo (máximo 120 caracteres)'
        : 'es demasiado largo (máximo 2048 caracteres)';
    case 'invalid_url':
      return 'debe ser una URL http o https válida (p. ej. https://api.acme.com/health)';
    case 'private_target':
      return 'no puede apuntar a direcciones privadas, locales o internas (localhost, 10.x, 192.168.x…)';
    case 'invalid_method':
      return 'método HTTP no válido; usa GET, HEAD, POST, PUT, PATCH, DELETE u OPTIONS';
    case 'out_of_range':
      if (input === 'interval') return 'fuera de rango; el intervalo va de 30 a 3600 segundos';
      if (input === 'timeout') return 'fuera de rango; el timeout va de 1 a 30 segundos';
      return 'valor fuera del rango permitido';
    case 'invalid_expected_status':
      return 'usa códigos HTTP 100-599 o rangos separados por comas, p. ej. "200", "200-299,301"';
    case 'service_not_found':
      return 'el servicio no existe en este proyecto';
    case 'too_many_headers':
    case 'invalid_header':
    case 'duplicate_header':
      return NO_SECRETS;
    default:
      return `no válido (${code})`;
  }
}

const stripPrefix = (code: string) => code.replace(/^monitoring\.errors\./, '');

/** Turns the API's per-field validation failure into one message the agent can act on. */
export function describeValidation(errors: Record<string, string>): string {
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const [field, raw] of Object.entries(errors)) {
    const secret = field === 'headers' || field.startsWith('headers.') || field === 'body';
    const input = secret ? field : (FIELD_TO_INPUT[field] ?? field);
    const text = secret ? NO_SECRETS : explainCode(stripPrefix(raw), input);
    const line = secret ? text : `${input}: ${text}`;
    if (!seen.has(line)) lines.push(line);
    seen.add(line);
  }
  return `Monitor no válido. Corrige: ${lines.join('; ')}.`;
}

/** Runs an API call, translating the monitoring-specific failures into agent-friendly messages. */
async function api<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (err) {
    if (err instanceof GitOpsApiError) {
      if (err.code === 'module_disabled') {
        throw new ToolMessageError(
          'Monitoring no está activado en este proyecto; actívalo en Ajustes del proyecto.',
          err,
        );
      }
      if (err.code === 'mcp_monitor_secrets_not_allowed') {
        throw new ToolMessageError(NO_SECRETS, err);
      }
      if (err.code === 'validation_failed' && err.fieldErrors) {
        throw new ToolMessageError(describeValidation(err.fieldErrors), err);
      }
    }
    throw err;
  }
}

// ---- Formatting helpers --------------------------------------------------------------------------

function ago(since: string, now = Date.now()): string {
  const minutes = Math.max(0, Math.round((now - Date.parse(since)) / 60_000));
  if (Number.isNaN(minutes)) return 'hace un tiempo';
  if (minutes < 1) return 'hace menos de 1 min';
  if (minutes < 60) return `hace ${minutes} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `hace ${hours} h`;
  return `hace ${Math.round(hours / 24)} días`;
}

/** The API sends uptime as a 0..1 ratio. */
function percent(ratio: number | null | undefined): string {
  if (ratio == null) return 'n/d';
  return `${(Math.round(ratio * 10_000) / 100).toString()}%`;
}

const short = (text: string | null | undefined, max = 120) =>
  !text ? '' : text.length > max ? `${text.slice(0, max - 1)}…` : text;

function incidentNote(i: ApiOpenIncident): string {
  const cause = short(i.cause, 80);
  return `${i.name} desde ${ago(i.since)}${cause ? `: ${cause}` : ''}`;
}

/** "acme/billing: 5 up, 1 down (api-health desde hace 12 min: timeout) · 0 degradados" */
function statusSummary(label: string, s: ApiMonitoringStatus): string {
  if (s.total === 0) return `${label}: no hay monitores configurados.`;
  const notes = (status: string) => {
    const list = s.openIncidents.filter((i) => i.status === status).map(incidentNote);
    return list.length ? ` (${list.join('; ')})` : '';
  };
  const extras = [
    s.paused ? `${s.paused} en pausa` : '',
    s.pending ? `${s.pending} pendientes de primer chequeo` : '',
  ].filter(Boolean);
  return (
    `${label}: ${s.up} up, ${s.down} down${notes('down')} · ${s.degraded} degradados${notes('degraded')}` +
    (extras.length ? ` · ${extras.join(', ')}` : '')
  );
}

/** Same derivation the API does for a whole project, but over an already-filtered list. */
function countStatuses(monitors: ApiMonitorSummary[]) {
  const counts = { up: 0, degraded: 0, down: 0, paused: 0, pending: 0 };
  for (const m of monitors) counts[m.status]++;
  return { ...counts, total: monitors.length };
}

const intervalText = (seconds: number) => `${seconds} s`;

// ---- Output schemas ------------------------------------------------------------------------------

const statusEnum = z.enum(['up', 'degraded', 'down', 'paused', 'pending']);

const incidentSchema = z.object({
  id: z.string(),
  status: z.string(),
  cause: z.string().nullable(),
  httpStatus: z.number().nullable(),
  error: z.string().nullable(),
  startedAt: z.string(),
  endedAt: z.string().nullable(),
  failedChecks: z.number(),
});

const monitorSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  method: z.string(),
  url: z.string(),
  serviceId: z.string().nullable(),
  enabled: z.boolean(),
  status: statusEnum,
  uptime24h: z.number().nullable(),
  hasHeaders: z.boolean(),
  hasBody: z.boolean(),
});

const monitorDetailSchema = monitorSummarySchema.extend({
  headerNames: z.array(z.string()),
  intervalSeconds: z.number(),
  timeoutMs: z.number(),
  expectedStatus: z.union([z.string(), z.number()]),
  uptime: z.object({
    h24: z.number().nullable(),
    d7: z.number().nullable(),
    d30: z.number().nullable(),
  }),
  openIncident: incidentSchema.nullable(),
  incidents: z.array(incidentSchema),
});

/** Only the fields we know are safe: never header values or the body. */
function pickSummary(m: ApiMonitorSummary): ApiMonitorSummary {
  return {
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
  };
}

const pickIncident = (i: ApiIncident): ApiIncident => ({
  id: i.id,
  status: i.status,
  cause: i.cause ? short(i.cause, 200) : null,
  httpStatus: i.httpStatus,
  error: i.error ? short(i.error, 200) : null,
  startedAt: i.startedAt,
  endedAt: i.endedAt,
  failedChecks: i.failedChecks,
});

function pickDetail(m: ApiMonitorDetail): ApiMonitorDetail {
  return {
    ...pickSummary(m),
    headerNames: m.headerNames ?? [],
    intervalSeconds: m.intervalSeconds,
    timeoutMs: m.timeoutMs,
    expectedStatus: m.expectedStatus,
    uptime: { h24: m.uptime?.h24 ?? null, d7: m.uptime?.d7 ?? null, d30: m.uptime?.d30 ?? null },
    openIncident: m.openIncident ? pickIncident(m.openIncident) : null,
    incidents: (m.incidents ?? []).slice(0, 10).map(pickIncident),
  };
}

// ---- Create helpers -----------------------------------------------------------------------------

/** Name derived from host + path: `https://api.acme.com/health` -> `api.acme.com/health`. */
export function deriveMonitorName(url: string): string {
  try {
    const parsed = new URL(url);
    const path = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.host}${path}`.slice(0, 120);
  } catch {
    return url.slice(0, 120);
  }
}

async function projectOfService(ctx: ToolContext, service: ResolvedService, project?: string) {
  if (service.project) {
    if (project) {
      const given = await resolveProject(ctx.client, project);
      if (given.id !== service.project.id) {
        throw new ResolveError(
          `El servicio ${service.name} pertenece a ${projectLabel(service.project)}, no a ${projectLabel(given)}.`,
        );
      }
    }
    return service.project;
  }
  if (project) return resolveProject(ctx.client, project);
  throw new ResolveError(
    'Con un id de servicio no puedo saber su proyecto. Usa org/proyecto/servicio o indica también el proyecto.',
  );
}

// ---- Tools ---------------------------------------------------------------------------------------

export function registerMonitoringTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    'get_monitoring_status',
    {
      title: 'Monitoring status',
      description:
        'Answers "is everything OK?": how many monitors are up, degraded, down, paused or pending, and ' +
        'which ones have an open incident (since when and why). Pass exactly one of `project` ' +
        '("org/project" or id) for a whole project, or `service` ("org/project/service" or id) to ' +
        'look only at the monitors linked to that service.',
      inputSchema: {
        project: z.string().optional().describe('Project as "org/project" or id.'),
        service: z
          .string()
          .optional()
          .describe('Service as "org/project/service" or id. Alternative to `project`.'),
      },
      outputSchema: {
        scope: z.string(),
        up: z.number(),
        degraded: z.number(),
        down: z.number(),
        paused: z.number(),
        pending: z.number(),
        total: z.number(),
        openIncidents: z.array(
          z.object({
            monitorId: z.string(),
            name: z.string(),
            status: z.string(),
            since: z.string(),
            cause: z.string().nullable(),
          }),
        ),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ project, service }) =>
      runTool(ctx, 'get_monitoring_status', async () => {
        if (!project && !service) {
          throw new ResolveError('Indica `project` o `service` (exactamente uno de los dos).');
        }
        if (project && service) {
          throw new ResolveError(
            'Indica solo uno: `project` (todo el proyecto) o `service` (solo ese servicio), no ambos.',
          );
        }
        if (project) {
          const p = await resolveProject(ctx.client, project);
          const status = await api(() =>
            ctx.client.get<ApiMonitoringStatus>('/api/monitoring/status', { projectId: p.id }),
          );
          const label = projectLabel(p);
          return toolResult(statusSummary(label, status), { scope: label, ...status });
        }

        const svc = await resolveService(ctx.client, service!);
        const p = await projectOfService(ctx, svc);
        const label = `${projectLabel(p)}/${svc.slug ?? svc.name}`;
        const monitors = await api(() =>
          fetchAll<ApiMonitorSummary>(ctx.client, '/api/monitoring/monitors', {
            projectId: p.id,
            serviceId: svc.id,
          }),
        );
        // The list has no incident info: fetch the detail of the (few) failing monitors.
        const failing = monitors.filter((m) => m.status === 'down' || m.status === 'degraded');
        const details = await Promise.all(
          failing
            .slice(0, 10)
            .map((m) => ctx.client.get<ApiMonitorDetail>(`/api/monitoring/monitors/${m.id}`)),
        );
        const openIncidents: ApiOpenIncident[] = details.flatMap((d) =>
          d.openIncident
            ? [
                {
                  monitorId: d.id,
                  name: d.name,
                  status: d.openIncident.status,
                  since: d.openIncident.startedAt,
                  cause: d.openIncident.cause,
                },
              ]
            : [],
        );
        const status: ApiMonitoringStatus = { ...countStatuses(monitors), openIncidents };
        return toolResult(statusSummary(label, status), { scope: label, ...status });
      }),
  );

  server.registerTool(
    'list_monitors',
    {
      title: 'List monitors',
      description:
        'Lists the uptime monitors of a project (optionally only those linked to a service) with ' +
        'status and 24h uptime. Use get_monitor for uptime 7d/30d and incidents.',
      inputSchema: {
        project: z.string().describe('Project as "org/project" or id.'),
        service: z
          .string()
          .optional()
          .describe('Only monitors linked to this service ("org/project/service" or id).'),
        limit: z.number().int().min(1).max(100).optional().describe('Page size (default 25).'),
        cursor: z.string().optional().describe('nextCursor from a previous call.'),
      },
      outputSchema: { monitors: z.array(monitorSummarySchema), nextCursor: z.string().nullable() },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ project, service, limit, cursor }) =>
      runTool(ctx, 'list_monitors', async () => {
        const p = await resolveProject(ctx.client, project);
        let serviceId: string | undefined;
        if (service) {
          const svc = await resolveService(ctx.client, service);
          if (svc.project && svc.project.id !== p.id) {
            throw new ResolveError(
              `El servicio ${svc.name} pertenece a ${projectLabel(svc.project)}, no a ${projectLabel(p)}.`,
            );
          }
          serviceId = svc.id;
        }
        const page = await api(() =>
          ctx.client.get<Page<ApiMonitorSummary>>('/api/monitoring/monitors', {
            projectId: p.id,
            serviceId,
            limit,
            cursor,
          }),
        );
        const monitors = page.items.map(pickSummary);
        const label = projectLabel(p);
        const summary = monitors.length
          ? `${monitors.length} ${monitors.length === 1 ? 'monitor' : 'monitores'} en ${label}: ` +
            monitors
              .map((m) => `${m.name} (${m.status}, uptime 24h ${percent(m.uptime24h)})`)
              .join(', ') +
            (page.nextCursor ? ' (hay más, usa cursor)' : '')
          : `No hay monitores en ${label}.`;
        return toolResult(summary, { monitors, nextCursor: page.nextCursor });
      }),
  );

  server.registerTool(
    'get_monitor',
    {
      title: 'Get monitor',
      description:
        'Details of one monitor: configuration, uptime 24h/7d/30d (as percentages in the summary), ' +
        'the open incident if any and the latest incidents. Header values and body are never ' +
        'returned, only header names and whether a body exists.',
      inputSchema: { id: z.string().describe('Monitor id (from list_monitors).') },
      outputSchema: monitorDetailSchema.shape,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ id }) =>
      runTool(ctx, 'get_monitor', async () => {
        const raw = await api(() =>
          ctx.client.get<ApiMonitorDetail>(`/api/monitoring/monitors/${encodeURIComponent(id)}`),
        );
        const m = pickDetail(raw);
        const parts = [
          `${m.name}: ${m.status}`,
          `${m.method} ${m.url} cada ${intervalText(m.intervalSeconds)}`,
          `uptime 24h ${percent(m.uptime.h24)} · 7d ${percent(m.uptime.d7)} · 30d ${percent(m.uptime.d30)}`,
        ];
        if (m.openIncident) {
          const cause = short(m.openIncident.cause ?? m.openIncident.error, 80);
          parts.push(
            `incidente abierto (${m.openIncident.status}) desde ${ago(m.openIncident.startedAt)}${cause ? `: ${cause}` : ''}`,
          );
        } else {
          parts.push('sin incidente abierto');
        }
        parts.push(`${m.incidents.length} incidentes recientes`);
        if (m.hasHeaders) parts.push(`cabeceras: ${m.headerNames.join(', ')} (valores ocultos)`);
        if (m.hasBody) parts.push('con body (oculto)');
        return toolResult(parts.join(' · '), m);
      }),
  );

  server.registerTool(
    'create_monitor',
    {
      title: 'Create monitor',
      description:
        'Creates an HTTP uptime monitor for a URL in a project. It does NOT support request headers ' +
        'or body (not allowed through MCP in v1). Defaults: GET, every 60 s, timeout 10 s, expects ' +
        'a 2xx status. Private/internal addresses are rejected. Monitoring must be enabled in the ' +
        'project. This writes data: confirm the details with the user first.',
      inputSchema: {
        project: z.string().describe('Project as "org/project" or id.'),
        url: z.string().describe('Public http(s) URL to check, e.g. https://api.acme.com/health.'),
        name: z
          .string()
          .optional()
          .describe('Monitor name (max 120). Defaults to host + path of the URL.'),
        method: z
          .string()
          .optional()
          .describe('HTTP method: GET (default), HEAD, POST, PUT, PATCH, DELETE or OPTIONS.'),
        interval: z
          .number()
          .int()
          .optional()
          .describe('Seconds between checks, 30 to 3600 (default 60).'),
        timeout: z
          .number()
          .int()
          .optional()
          .describe('Seconds to wait for a response, 1 to 30 (default 10).'),
        expected_status: z
          .union([z.string(), z.number()])
          .optional()
          .describe('Expected HTTP status: a code or ranges, e.g. 200 or "200-299,301".'),
        service: z
          .string()
          .optional()
          .describe('Link the monitor to this service ("org/project/service" or id).'),
      },
      outputSchema: monitorDetailSchema.shape,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    ({ project, url, name, method, interval, timeout, expected_status, service }) =>
      runTool(ctx, 'create_monitor', async () => {
        const p = await resolveProject(ctx.client, project);
        let serviceId: string | undefined;
        if (service) {
          const svc = await resolveService(ctx.client, service);
          if (svc.project && svc.project.id !== p.id) {
            throw new ResolveError(
              `El servicio ${svc.name} pertenece a ${projectLabel(svc.project)}, no a ${projectLabel(p)}.`,
            );
          }
          serviceId = svc.id;
        }
        // Explicit allowlist: nothing else (headers, body…) can ever reach the API from here.
        const body: CreateMonitorBody = {
          projectId: p.id,
          name: name?.trim() || deriveMonitorName(url.trim()),
          url: url.trim(),
          ...(method ? { method } : {}),
          ...(serviceId ? { serviceId } : {}),
          ...(interval !== undefined ? { intervalSeconds: interval } : {}),
          ...(timeout !== undefined ? { timeoutMs: timeout * 1000 } : {}),
          ...(expected_status !== undefined ? { expectedStatus: expected_status } : {}),
        };
        const raw = await api(() =>
          ctx.client.post<ApiMonitorDetail>('/api/monitoring/monitors', body),
        );
        const m = pickDetail(raw);
        return toolResult(
          `Monitor creado: ${m.name} (${m.method} ${m.url} cada ${intervalText(m.intervalSeconds)}) en ${projectLabel(p)}. ` +
            `Empezará a chequearse en breve. Id: ${m.id}`,
          m,
        );
      }),
  );

  server.registerTool(
    'test_monitor',
    {
      title: 'Test monitor',
      description:
        'Runs one check of an existing monitor right now and returns the outcome (status, HTTP ' +
        'status, latency, error). Nothing is saved to its history.',
      inputSchema: { id: z.string().describe('Monitor id (from list_monitors).') },
      outputSchema: {
        status: z.string(),
        httpStatus: z.number().nullable(),
        latencyMs: z.number().nullable(),
        error: z.string().nullable(),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    ({ id }) =>
      runTool(ctx, 'test_monitor', async () => {
        const r = await api(() =>
          ctx.client.post<ApiMonitorTestResult>(
            `/api/monitoring/monitors/${encodeURIComponent(id)}/test`,
          ),
        );
        const result = {
          status: r.status,
          httpStatus: r.httpStatus,
          latencyMs: r.latencyMs,
          error: r.error ? short(r.error, 200) : null,
        };
        const parts = [`Chequeo de prueba: ${result.status}`];
        if (result.httpStatus != null) parts.push(`HTTP ${result.httpStatus}`);
        if (result.latencyMs != null) parts.push(`${result.latencyMs} ms`);
        if (result.error) parts.push(`error: ${result.error}`);
        return toolResult(parts.join(' · '), result);
      }),
  );
}
