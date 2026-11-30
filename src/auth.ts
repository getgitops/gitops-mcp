import { createHash } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { GitOpsApiClient, GitOpsApiError } from './api/client.js';
import type { Config } from './config.js';

const WHOAMI_PATH = '/api/whoami';
const CACHE_TTL_MS = 60_000;
const CACHE_MAX_ENTRIES = 1000;

export const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, Mcp-Protocol-Version',
  'Access-Control-Expose-Headers': 'WWW-Authenticate',
  'Access-Control-Max-Age': '86400',
} as const;

export const METADATA_CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Mcp-Protocol-Version',
  'Access-Control-Max-Age': '86400',
} as const;

const WELL_KNOWN = '/.well-known/oauth-protected-resource';

/** Path suffix of the public MCP URL ("/mcp"), empty when it has no path. */
function resourcePathSuffix(mcpPublicUrl: string): string {
  const pathname = new URL(mcpPublicUrl).pathname.replace(/\/+$/, '');
  return pathname === '/' ? '' : pathname;
}

/** Paths that serve the Protected Resource Metadata (RFC 9728), empty if OAuth is disabled. */
export function metadataPaths(config: Config): string[] {
  if (!config.mcpPublicUrl) return [];
  const suffix = resourcePathSuffix(config.mcpPublicUrl);
  return suffix ? [WELL_KNOWN, WELL_KNOWN + suffix] : [WELL_KNOWN];
}

export function protectedResourceMetadata(config: Config): Record<string, unknown> {
  return {
    resource: config.mcpPublicUrl,
    authorization_servers: [config.authServerUrl],
    bearer_methods_supported: ['header'],
    scopes_supported: ['mcp'],
    resource_name: 'GitOps',
  };
}

/** `WWW-Authenticate` challenge, with the metadata pointer when OAuth discovery is enabled. */
export function wwwAuthenticate(config: Config): string {
  const base = 'Bearer realm="gitops-mcp"';
  if (!config.mcpPublicUrl) return base;
  const origin = new URL(config.mcpPublicUrl).origin;
  const suffix = resourcePathSuffix(config.mcpPublicUrl);
  return `${base}, resource_metadata="${origin}${WELL_KNOWN}${suffix}"`;
}

export type TokenCheck =
  { ok: true } | { ok: false; status: 401 | 429 | 503; message: string; retryAfter?: number };

/**
 * Validates the caller's token against `GET /api/whoami`, so an expired or revoked token fails
 * with HTTP 401 (and OAuth clients know they must refresh). Only successes are cached, keyed by
 * the sha256 of the Authorization value: neither the token nor its hash is ever logged.
 */
export class TokenValidator {
  private readonly cache = new Map<string, number>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly ttlMs = CACHE_TTL_MS,
    private readonly maxEntries = CACHE_MAX_ENTRIES,
  ) {}

  async validate(authorization: string, client: GitOpsApiClient): Promise<TokenCheck> {
    const key = createHash('sha256').update(authorization).digest('hex');
    const expires = this.cache.get(key);
    if (expires !== undefined) {
      if (expires > this.now()) return { ok: true };
      this.cache.delete(key);
    }
    try {
      await client.get(WHOAMI_PATH);
    } catch (err) {
      if (err instanceof GitOpsApiError) {
        if (err.status === 401 || err.status === 403) {
          return {
            ok: false,
            status: 401,
            message: 'Unauthorized: invalid, expired or revoked token (GitOps MCP key or OAuth).',
          };
        }
        if (err.status === 429) {
          return {
            ok: false,
            status: 429,
            message: 'Too many requests to the GitOps API. Retry shortly.',
            ...(err.retryAfter !== undefined ? { retryAfter: err.retryAfter } : {}),
          };
        }
      }
      return {
        ok: false,
        status: 503,
        message: 'GitOps API is temporarily unavailable. Try again in a moment.',
      };
    }
    if (this.cache.size >= this.maxEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(key, this.now() + this.ttlMs);
    return { ok: true };
  }
}

export function sendNoContent(res: ServerResponse, headers: Record<string, string>): void {
  if (res.headersSent) return;
  res.writeHead(204, headers);
  res.end();
}
