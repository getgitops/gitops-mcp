import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { VERSION } from './api/client.js';
import { registerTools } from './tools/index.js';
import type { ToolContext } from './tools/context.js';

/** A fresh MCP server for one request (stateless mode). */
export function createMcpServer(ctx: ToolContext): McpServer {
  const server = new McpServer({ name: 'gitops-mcp', version: VERSION });
  registerTools(server, ctx);
  return server;
}
