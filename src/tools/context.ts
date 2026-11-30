import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { GitOpsApiError, type GitOpsApiClient } from '../api/client.js';
import type { Logger } from '../log.js';
import { ToolMessageError, toolError } from './result.js';

/** What every tool gets. One per MCP request; `client` already carries the caller's token. */
export interface ToolContext {
  client: GitOpsApiClient;
  log: Logger;
  requestId?: string;
}

/**
 * Runs a tool body: times it, logs name + duration + API status (never arguments or results) and
 * turns any thrown error into an `isError` tool result. Use it in every tool handler.
 */
export async function runTool(
  ctx: ToolContext,
  tool: string,
  body: () => Promise<CallToolResult>,
): Promise<CallToolResult> {
  const started = Date.now();
  const base = { tool, ...(ctx.requestId ? { requestId: ctx.requestId } : {}) };
  try {
    const result = await body();
    ctx.log.info('tool ok', { ...base, durationMs: Date.now() - started });
    return result;
  } catch (err) {
    const api = err instanceof ToolMessageError ? err.api : err;
    ctx.log.warn('tool error', {
      ...base,
      durationMs: Date.now() - started,
      ...(api instanceof GitOpsApiError ? { apiStatus: api.status, code: api.code } : {}),
    });
    return toolError(err);
  }
}
