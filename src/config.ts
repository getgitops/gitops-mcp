export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';

export interface Config {
  port: number;
  apiUrl: string;
  apiTimeoutMs: number;
  /** Public URL of the MCP endpoint (OAuth discovery). Undefined = OAuth discovery disabled. */
  mcpPublicUrl?: string;
  /** Issuer of the OAuth Authorization Server (GitOps). */
  authServerUrl: string;
  logLevel: LogLevel;
}

const LOG_LEVELS: readonly LogLevel[] = ['debug', 'info', 'warn', 'error', 'silent'];

function positiveInt(name: string, raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${name} must be a positive integer`);
  return n;
}

function optionalUrl(name: string, raw: string | undefined): string | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${name} must be a valid URL`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${name} must be an http(s) URL`);
  }
  return value.replace(/\/+$/, '');
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const apiUrl = env.GITOPS_API_URL?.trim();
  if (!apiUrl) throw new Error('GITOPS_API_URL is required');
  try {
    new URL(apiUrl);
  } catch {
    throw new Error('GITOPS_API_URL must be a valid URL');
  }
  const level = (env.LOG_LEVEL?.trim().toLowerCase() || 'info') as LogLevel;
  if (!LOG_LEVELS.includes(level)) {
    throw new Error(`LOG_LEVEL must be one of ${LOG_LEVELS.join(', ')}`);
  }
  const cleanApiUrl = apiUrl.replace(/\/+$/, '');
  const mcpPublicUrl = optionalUrl('MCP_PUBLIC_URL', env.MCP_PUBLIC_URL);
  return {
    port: positiveInt('PORT', env.PORT, 3000),
    apiUrl: cleanApiUrl,
    apiTimeoutMs: positiveInt('GITOPS_API_TIMEOUT_MS', env.GITOPS_API_TIMEOUT_MS, 10000),
    ...(mcpPublicUrl ? { mcpPublicUrl } : {}),
    authServerUrl: optionalUrl('GITOPS_AUTH_SERVER_URL', env.GITOPS_AUTH_SERVER_URL) ?? cleanApiUrl,
    logLevel: level,
  };
}
