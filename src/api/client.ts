import type { ApiErrorBody } from './types.js';

export const VERSION = '0.2.0';

export class GitOpsApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly fieldErrors?: Record<string, string>;
  /** Seconds, from `Retry-After`. */
  readonly retryAfter?: number;

  constructor(init: {
    status: number;
    code: string;
    message: string;
    fieldErrors?: Record<string, string>;
    retryAfter?: number;
  }) {
    super(init.message);
    this.name = 'GitOpsApiError';
    this.status = init.status;
    this.code = init.code;
    if (init.fieldErrors) this.fieldErrors = init.fieldErrors;
    if (init.retryAfter !== undefined) this.retryAfter = init.retryAfter;
  }
}

export type QueryValue = string | number | boolean | undefined | null;
export type Query = Record<string, QueryValue>;

export interface ClientOptions {
  baseUrl: string;
  /** The caller's `Authorization` header value, forwarded as is. Never stored or logged. */
  authorization: string;
  timeoutMs?: number;
  /** Retries for GET on network errors, 502, 503 and 504. */
  retries?: number;
  /** Base backoff in ms (doubles each retry). */
  backoffMs?: number;
  fetch?: typeof fetch;
  /** Called once per API call (never with headers or bodies). */
  onCall?: (info: { method: string; path: string; status: number; durationMs: number }) => void;
}

const RETRY_STATUS = new Set([502, 503, 504]);
const MAX_RETRY_AFTER_S = 10;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class GitOpsApiClient {
  private readonly baseUrl: string;
  private readonly authorization: string;
  private readonly timeoutMs: number;
  private readonly retries: number;
  private readonly backoffMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly onCall: ClientOptions['onCall'];

  constructor(options: ClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.authorization = options.authorization;
    this.timeoutMs = options.timeoutMs ?? 10000;
    this.retries = options.retries ?? 2;
    this.backoffMs = options.backoffMs ?? 200;
    this.fetchImpl = options.fetch ?? fetch;
    this.onCall = options.onCall;
  }

  get<T>(path: string, query?: Query): Promise<T> {
    return this.request<T>('GET', path, query);
  }

  /** Always sends a JSON body (`{}` when there is none): the API's CSRF guard needs it. */
  post<T>(path: string, body: unknown = {}): Promise<T> {
    return this.request<T>('POST', path, undefined, body ?? {});
  }

  private buildUrl(path: string, query?: Query): string {
    const url = new URL(this.baseUrl + path);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined && value !== null && value !== '') {
        url.searchParams.set(key, String(value));
      }
    }
    return url.toString();
  }

  private async request<T>(
    method: 'GET' | 'POST',
    path: string,
    query?: Query,
    body?: unknown,
  ): Promise<T> {
    const url = this.buildUrl(path, query);
    const maxRetries = method === 'GET' ? this.retries : 0;
    const started = Date.now();
    let lastError: unknown;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      let waitMs = this.backoffMs * 2 ** attempt;
      try {
        const response = await this.attempt(method, url, body);
        if (response.ok) {
          this.onCall?.({
            method,
            path,
            status: response.status,
            durationMs: Date.now() - started,
          });
          return (await response.json()) as T;
        }
        const error = await this.toApiError(response);
        this.onCall?.({ method, path, status: response.status, durationMs: Date.now() - started });
        if (attempt < maxRetries && RETRY_STATUS.has(response.status)) {
          if (response.status === 503 && error.retryAfter !== undefined) {
            waitMs = Math.min(error.retryAfter, MAX_RETRY_AFTER_S) * 1000;
          }
          lastError = error;
          await sleep(waitMs);
          continue;
        }
        throw error;
      } catch (err) {
        if (err instanceof GitOpsApiError) throw err;
        lastError = this.toNetworkError(err);
        if (attempt < maxRetries) {
          await sleep(waitMs);
          continue;
        }
        this.onCall?.({ method, path, status: 0, durationMs: Date.now() - started });
        throw lastError;
      }
    }
    throw lastError;
  }

  private attempt(method: string, url: string, body: unknown): Promise<Response> {
    const headers: Record<string, string> = {
      Authorization: this.authorization,
      Accept: 'application/json',
      'User-Agent': `gitops-mcp/${VERSION}`,
    };
    const init: RequestInit = { method, headers, signal: AbortSignal.timeout(this.timeoutMs) };
    if (method === 'POST') {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body ?? {});
    }
    return this.fetchImpl(url, init);
  }

  private toNetworkError(err: unknown): GitOpsApiError {
    const timedOut =
      err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
    return new GitOpsApiError(
      timedOut
        ? {
            status: 504,
            code: 'timeout',
            message: `GitOps API timed out after ${this.timeoutMs} ms`,
          }
        : { status: 502, code: 'network_error', message: 'Could not reach the GitOps API' },
    );
  }

  private async toApiError(response: Response): Promise<GitOpsApiError> {
    let parsed: Partial<ApiErrorBody> = {};
    try {
      parsed = (await response.json()) as Partial<ApiErrorBody>;
    } catch {
      // non-JSON error body (e.g. a proxy page): fall back to the status text
    }
    const retryAfterRaw = Number(response.headers.get('retry-after'));
    return new GitOpsApiError({
      status: response.status,
      code: parsed.code ?? 'http_error',
      message: parsed.error ?? `GitOps API answered ${response.status}`,
      ...(parsed.errors ? { fieldErrors: parsed.errors } : {}),
      ...(Number.isFinite(retryAfterRaw) && response.headers.has('retry-after')
        ? { retryAfter: retryAfterRaw }
        : {}),
    });
  }
}

/** Follows `nextCursor` until the end and returns every item. */
export async function fetchAll<T>(
  client: GitOpsApiClient,
  path: string,
  query: Query = {},
  maxPages = 50,
): Promise<T[]> {
  const items: T[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < maxPages; i++) {
    const page = await client.get<{ items: T[]; nextCursor: string | null }>(path, {
      ...query,
      limit: 100,
      cursor,
    });
    items.push(...page.items);
    if (!page.nextCursor) break;
    cursor = page.nextCursor;
  }
  return items;
}
