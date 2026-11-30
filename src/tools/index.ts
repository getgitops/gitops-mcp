import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerCodeReportTools } from './code-report.js';
import type { ToolContext } from './context.js';
import { registerCveTools } from './cves.js';
import { registerMonitoringTools } from './monitoring.js';

/** One file per area, so features can be added in parallel without touching each other. */
export function registerTools(server: McpServer, ctx: ToolContext): void {
  registerCodeReportTools(server, ctx);
  registerCveTools(server, ctx);
  registerMonitoringTools(server, ctx);
}
