import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import * as z from 'zod';
import type { Page, ApiProject } from '../api/types.js';
import { projectLabel, resolveOrganization } from '../resolve.js';
import { runTool, type ToolContext } from './context.js';
import { toolResult } from './result.js';

const projectSchema = z.object({
  id: z.string(),
  slug: z.string().nullable(),
  name: z.string(),
  organization: z.object({ id: z.string(), slug: z.string(), name: z.string() }),
  modules: z.array(z.string()),
});

export function registerCodeReportTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    'list_projects',
    {
      title: 'List projects',
      description:
        'Lists the GitOps projects the user can see, with their org/project slug, id and enabled modules. ' +
        'Use it first to discover what exists. Other tools accept "org/project" or an id.',
      inputSchema: {
        organization: z
          .string()
          .optional()
          .describe('Organization slug or id. Omit to list every organization.'),
        limit: z.number().int().min(1).max(100).optional().describe('Page size (default 25).'),
        cursor: z.string().optional().describe('nextCursor from a previous call.'),
      },
      outputSchema: { projects: z.array(projectSchema), nextCursor: z.string().nullable() },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ organization, limit, cursor }) =>
      runTool(ctx, 'list_projects', async () => {
        const org = organization ? await resolveOrganization(ctx.client, organization) : null;
        const page = await ctx.client.get<Page<ApiProject>>('/api/projects', {
          organizationId: org?.id,
          limit,
          cursor,
        });
        const labels = page.items.map(projectLabel);
        const summary = page.items.length
          ? `${page.items.length} ${page.items.length === 1 ? 'proyecto' : 'proyectos'}: ${labels.join(', ')}` +
            (page.nextCursor ? ' (hay más, usa cursor)' : '')
          : 'No hay proyectos visibles.';
        return toolResult(summary, { projects: page.items, nextCursor: page.nextCursor });
      }),
  );

  // TODO(#129): list_services, get_service_report, list_service_vulnerabilities
}
