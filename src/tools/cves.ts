import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import * as z from 'zod';
import type { ApiCveDetail, ApiCveFeed, ApiCveWatchlist } from '../api/types.js';
import { resolveOrganization } from '../resolve.js';
import { runTool, type ToolContext } from './context.js';
import { toolResult } from './result.js';

const FEED_DISABLED = 'El feed de CVEs por tecnología está desactivado en esta instancia.';
const SEVERITIES = ['low', 'medium', 'high', 'critical'] as const;
const MAX_REFERENCES = 10;
const MAX_DETAILS = 1000;

const cveItemSchema = z.object({
  id: z.string(),
  aliases: z.array(z.string()),
  severity: z.string(),
  cvss: z.number().nullable(),
  epss: z.number().nullable(),
  kev: z.boolean(),
  technologies: z.array(z.string()),
  summary: z.string(),
  publishedAt: z.string().nullable(),
  modifiedAt: z.string().nullable(),
  affectsMe: z.boolean().optional(),
});

const orgField = z.string().describe('Organization slug or id.');

export function registerCveTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    'list_technology_cves',
    {
      title: 'List CVEs of the technologies an organization watches',
      description:
        'Lists the CVEs of the organization CVE feed (the technologies it watches, e.g. Node.js, PostgreSQL), ' +
        'newest/most relevant first, with severity, CVSS, EPSS, KEV (actively exploited) and a short summary. ' +
        'Use affects_me=true to keep only the CVEs that affect services scanned in the organization projects ' +
        '(needs permission to read the organization projects, otherwise it fails with a permission error). ' +
        'The severity filter is a MINIMUM: "high" returns high and critical. ' +
        'If the feed is disabled on this instance it says so, without error. ' +
        'To see the CVEs of one service use list_service_cves; for one CVE in detail use get_cve.',
      inputSchema: {
        organization: orgField,
        technology: z
          .string()
          .optional()
          .describe('Technology id from the watchlist (see get_cve_watchlist), e.g. "nodejs".'),
        severity: z.enum(SEVERITIES).optional().describe('Minimum severity.'),
        kev: z
          .boolean()
          .optional()
          .describe('true: only CVEs in the CISA KEV catalog (known exploited).'),
        affects_me: z
          .boolean()
          .optional()
          .describe('true: only CVEs that affect your scanned services.'),
        limit: z.number().int().min(1).max(100).optional().describe('Page size (default 25).'),
        cursor: z.string().optional().describe('nextCursor from a previous call.'),
      },
      outputSchema: {
        feedEnabled: z.boolean(),
        cves: z.array(cveItemSchema),
        total: z.number(),
        nextCursor: z.string().nullable(),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ organization, technology, severity, kev, affects_me, limit, cursor }) =>
      runTool(ctx, 'list_technology_cves', async () => {
        const org = await resolveOrganization(ctx.client, organization);
        const feed = await ctx.client.get<ApiCveFeed>('/api/cves/feed', {
          organizationId: org.id,
          technology,
          severity,
          kev,
          affectsMe: affects_me,
          limit,
          cursor,
        });
        if (!feed.feedEnabled) {
          return toolResult(FEED_DISABLED, {
            feedEnabled: false,
            cves: [],
            total: 0,
            nextCursor: null,
          });
        }
        const items = feed.items;
        const critical = items.filter((c) => c.severity === 'critical').length;
        const inKev = items.filter((c) => c.kev).length;
        const mine = items.filter((c) => c.affectsMe).length;
        const details = [
          critical ? `${critical} ${critical === 1 ? 'crítica' : 'críticas'}` : '',
          inKev ? `${inKev} en KEV` : '',
          mine ? `${mine} te ${mine === 1 ? 'afecta' : 'afectan'}` : '',
        ].filter(Boolean);
        const summary =
          `${feed.total} ${feed.total === 1 ? 'CVE' : 'CVEs'} en ${org.slug}` +
          (items.length && details.length ? ` (${details.join(', ')} en esta página)` : '') +
          (feed.nextCursor ? ' · hay más: usa cursor' : '');
        return toolResult(summary, {
          feedEnabled: true,
          cves: items,
          total: feed.total,
          nextCursor: feed.nextCursor,
        });
      }),
  );

  server.registerTool(
    'get_cve',
    {
      title: 'Get a CVE in detail',
      description:
        'Returns one CVE from the organization CVE feed: severity, CVSS (with vector), EPSS, KEV, CWE, ' +
        'affected packages, fixed versions, references and, when you can read the projects, which of ' +
        'your services are affected (as org/project/service). ' +
        'Use it after list_technology_cves or list_service_cves to answer "what is CVE-X and does it affect me?". ' +
        'The CVE must be in the feed of the organization (404 otherwise).',
      inputSchema: {
        id: z.string().describe('CVE id, e.g. "CVE-2026-12345" (or an alias such as a GHSA id).'),
        organization: orgField,
      },
      outputSchema: {
        feedEnabled: z.boolean(),
        cve: z
          .object({
            id: z.string(),
            title: z.string(),
            aliases: z.array(z.string()),
            severity: z.string(),
            cvss: z.number().nullable(),
            cvssVector: z.string().nullable(),
            epss: z.number().nullable(),
            epssPercentile: z.number().nullable(),
            kev: z.boolean(),
            kevAddedAt: z.string().nullable(),
            cwe: z.array(z.string()),
            technologies: z.array(z.string()),
            summary: z.string(),
            details: z.string(),
            fixedVersions: z.array(z.string()),
            affected: z.array(z.unknown()),
            references: z.array(z.unknown()),
            publishedAt: z.string().nullable(),
            modifiedAt: z.string().nullable(),
            affectsMe: z.boolean().optional(),
            affectedServices: z.array(z.object({ service: z.string(), id: z.string() })).optional(),
          })
          .nullable(),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ id, organization }) =>
      runTool(ctx, 'get_cve', async () => {
        const org = await resolveOrganization(ctx.client, organization);
        const detail = await ctx.client.get<ApiCveDetail>(
          `/api/cves/${encodeURIComponent(id.trim())}`,
          { organizationId: org.id },
        );
        if (!detail.feedEnabled) {
          return toolResult(FEED_DISABLED, { feedEnabled: false, cve: null });
        }
        const { feedEnabled: _enabled, affectedServices, references, details, ...rest } = detail;
        const services = affectedServices?.map((s) => ({
          service: `${org.slug}/${s.projectSlug}/${s.serviceSlug}`,
          id: s.serviceId,
        }));
        const cve = {
          ...rest,
          details: details.length > MAX_DETAILS ? `${details.slice(0, MAX_DETAILS - 1)}…` : details,
          references: references.slice(0, MAX_REFERENCES),
          ...(services ? { affectedServices: services } : {}),
        };
        const parts = [
          `${detail.id}: severidad ${detail.severity}`,
          detail.cvss !== null ? `CVSS ${detail.cvss}` : '',
          detail.kev ? 'en KEV (explotada activamente)' : '',
          detail.fixedVersions.length ? `arreglada en ${detail.fixedVersions.join(', ')}` : '',
        ].filter(Boolean);
        let summary = `${parts.join(' · ')}\n${detail.title}`;
        if (services) {
          summary += services.length
            ? `\nAfecta a: ${services.map((s) => s.service).join(', ')}.`
            : '\nNo afecta a ningún servicio escaneado.';
        }
        return toolResult(summary, { feedEnabled: true, cve });
      }),
  );

  server.registerTool(
    'get_cve_watchlist',
    {
      title: 'Get the CVE watchlist of an organization',
      description:
        'Returns which technologies the organization watches for CVEs (and the minimum severity / KEV settings). ' +
        'Use it to know the technology ids accepted by list_technology_cves.',
      inputSchema: { organization: orgField },
      outputSchema: {
        feedEnabled: z.boolean(),
        technologies: z.array(z.object({ id: z.string(), name: z.string() }).passthrough()),
        minSeverity: z.string().nullable(),
        includeKev: z.boolean(),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ organization }) =>
      runTool(ctx, 'get_cve_watchlist', async () => {
        const org = await resolveOrganization(ctx.client, organization);
        const list = await ctx.client.get<ApiCveWatchlist>('/api/cves/watchlist', {
          organizationId: org.id,
        });
        const names = list.technologies.map((t) => `${t.name} (${t.id})`);
        const summary =
          (names.length
            ? `${org.slug} vigila ${names.length} ${names.length === 1 ? 'tecnología' : 'tecnologías'}: ${names.join(', ')}.`
            : `${org.slug} no vigila ninguna tecnología.`) +
          (list.minSeverity ? ` Severidad mínima: ${list.minSeverity}.` : '') +
          (list.feedEnabled ? '' : ` ${FEED_DISABLED}`);
        return toolResult(summary, list);
      }),
  );
}
